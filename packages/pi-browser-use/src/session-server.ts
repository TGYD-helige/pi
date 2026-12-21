import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { classifyError, describeToolError } from '@amaster.ai/pi-shared';
import { createBrowserAdapter, isDirectExternalAdapter } from './adapter.js';
import { type BrowserUseConfig, resolveConfig } from './config.js';
import { DevToolsClient } from './index.js';
import { prepareBrowserProfile } from './profile.js';
import {
  BrowserAcquisitionError,
  type BrowserLifecycleAdapter,
  hasKnownBrowserId,
  type ManagedBrowser,
  validateBrowserBinding,
  validateBrowserExpiry,
} from './session-backend.js';
import type { SessionCleanupProgress } from './session-client.js';
import { createBrowserConnection, listenOnReachablePort } from './session-connection.js';
import { BrowserSessionError, BrowserToolNotDispatched, scriptValue } from './session-control.js';
import { loadConcurrencyMap } from './tool-groups.js';

const MAX_BYTES = 32 * 1024 * 1024;
const OPERATION_MS = 60_000;
const MAX_TOOL_CALLS = 8;
const VERIFICATION_FRESHNESS_MS = 5000;
const SHUTDOWN_DRAIN_MS = 1000;

async function bounded<T>(operation: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new BrowserSessionError(
                'Browser session cleanup timed out.',
                new DOMException('Cleanup deadline exceeded', 'TimeoutError'),
              ),
            ),
          milliseconds,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      }),
    ]);
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}

/** SDK hosts can run this in their own long-lived process and inject an adapter. */
export async function serveBrowserSession(
  config: BrowserUseConfig,
  token: string,
  options: {
    adapter?: BrowserLifecycleAdapter;
    browser?: ManagedBrowser;
    onAcquire?: (browser: ManagedBrowser, signal?: AbortSignal) => Promise<void>;
    onStop?: (
      reason: 'closed' | 'expired' | 'lost' | 'cleanup-failed',
      cleanup?: SessionCleanupProgress,
    ) => Promise<void>;
  } = {},
) {
  const session = config.session;
  if (!session?.enabled)
    throw new BrowserSessionError('Browser session retention is not configured.');
  if (!/^[a-f0-9]{64}$/.test(token))
    throw new BrowserSessionError('Browser session transport requires a random 32-byte hex token.');
  const retentionMs = session.retentionMs;
  const localParkingMs = session.localParkingMs;
  if (localParkingMs !== undefined) {
    resolveConfig(config);
    if (options.adapter)
      throw new BrowserSessionError('Local parking requires the direct browser adapter.');
  }
  const adapter = await createBrowserAdapter(config, options);
  const directExternal = isDirectExternalAdapter(adapter);
  const toolConcurrency = await loadConcurrencyMap();
  let managed: ManagedBrowser | undefined;
  let acquiring: Promise<void> | undefined;
  let releasing: Promise<void> | undefined;
  let replacing: Promise<void> | undefined;
  let acquisitionFailed = false;
  let browserCleanupFailed = false;
  let browserUsed = false;
  let recoveryFailed = false;
  let connection: Awaited<ReturnType<typeof createBrowserConnection>> | undefined;
  const startupSignal = AbortSignal.timeout(OPERATION_MS);
  const { session: _session, ...directConfig } = config;
  const {
    wsEndpoint: _ws,
    browserUrl: _url,
    wsHeaders: _headers,
    userDataDir: _profile,
    executablePath: _executable,
    channel: _channel,
    isolated: _isolated,
    autoConnect: _autoConnect,
    ...localConfig
  } = directConfig;
  let client = new DevToolsClient(directConfig);
  let owner: string | undefined;
  let ownerPid: number | undefined;
  let attachedOnce = false;
  let resumed = false;
  let requiresPageList = false;
  let refreshedSnapshots: Set<number> | undefined;
  const startedAt = Date.now();
  let lastSeen = Date.now();
  let expiresAt: number | undefined;
  let parkedUntil: number | undefined;
  let parkingLimit: number | undefined;
  let hardDeadline: number | undefined;
  let verifiedAt: number | undefined;
  let marker: { pageId: number; nonce: string } | undefined;
  let stopped = false;
  let stopFailed = false;
  let stopping: Promise<void> | undefined;
  let sweepScheduled = false;
  const activeCalls = new Set<Promise<unknown>>();
  const pendingCleanups = new Set<Promise<void>>();
  const pendingWrites = new Set<Promise<void>>();
  let terminalStop: { reason: 'cleanup-failed'; cleanup: SessionCleanupProgress } | undefined;
  let pendingToolCalls = 0;
  let toolLifetime = new AbortController();
  const lifetime = new AbortController();
  type ScheduledOperation = {
    pageId: number | undefined;
    running: boolean;
    signal: AbortSignal;
    operation: () => Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
    cancel: () => void;
  };
  const scheduled: ScheduledOperation[] = [];
  const preparation: ScheduledOperation[] = [];

  function removeOperation(queue: ScheduledOperation[], entry: ScheduledOperation) {
    const index = queue.indexOf(entry);
    if (index < 0) return;
    queue.splice(index, 1);
    entry.signal.removeEventListener('abort', entry.cancel);
    runScheduledOperations(queue);
  }

  function runScheduledOperations(queue: ScheduledOperation[]) {
    for (const entry of queue) {
      if (entry.running) continue;
      const predecessors = queue.slice(0, queue.indexOf(entry));
      if (
        predecessors.some(
          (previous) =>
            previous.pageId === undefined ||
            entry.pageId === undefined ||
            previous.pageId === entry.pageId,
        )
      )
        continue;
      entry.running = true;
      entry.signal.removeEventListener('abort', entry.cancel);
      void Promise.resolve()
        .then(entry.operation)
        .then(
          (result) => {
            removeOperation(queue, entry);
            entry.resolve(result);
          },
          (error) => {
            removeOperation(queue, entry);
            entry.reject(error);
          },
        );
    }
  }

  function scheduleOperation<T>(
    queue: ScheduledOperation[],
    pageId: number | undefined,
    signal: AbortSignal,
    operation: () => Promise<T>,
  ) {
    return new Promise<T>((resolve, reject) => {
      const entry: ScheduledOperation = {
        pageId,
        signal,
        operation,
        resolve: (value) => resolve(value as T),
        reject,
        running: false,
        cancel: () => {
          removeOperation(queue, entry);
          reject(signal.reason);
        },
      };
      queue.push(entry);
      signal.addEventListener('abort', entry.cancel, { once: true });
      if (signal.aborted) entry.cancel();
      else runScheduledOperations(queue);
    });
  }

  function abortStalledTools(checkedClient: DevToolsClient, callLifetime: AbortController) {
    if (checkedClient.getState() === 'stalled') callLifetime.abort();
  }

  function ownerExited() {
    if (!ownerPid) return false;
    try {
      process.kill(ownerPid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }

  function releaseManaged() {
    if (managed)
      releasing ??= bounded(
        Promise.resolve().then(() => adapter!.release(managed!, AbortSignal.timeout(15_000))),
        15_000,
      );
    return releasing;
  }

  async function closeBrowser(
    closingClient: DevToolsClient | undefined,
    closingConnection: Awaited<ReturnType<typeof createBrowserConnection>> | undefined,
  ) {
    const results = await Promise.allSettled(
      [() => closingClient?.close(), () => closingConnection?.close()].map((close) =>
        bounded(Promise.resolve().then(close), 15_000),
      ),
    );
    if (results.some((result) => result.status === 'rejected')) {
      browserCleanupFailed = true;
      console.error(
        '[pi-browser-use] browser session cleanup failed; provider inspection may be required',
      );
    }
  }

  function status() {
    let state = browserUsed ? 'active' : 'idle';
    if (expiresAt) state = expiresAt > Date.now() ? 'retained' : 'expired';
    if (parkedUntil) state = parkedUntil > Date.now() ? 'parked' : 'expired';
    if (hardDeadline !== undefined && hardDeadline <= Date.now()) state = 'expired';
    if (connection && !connection.alive) state = 'lost';
    if (stopped) state = 'ending';
    return {
      state,
      resumed,
      attached: owner !== undefined,
      toolState: recoveryFailed ? 'failed' : client.getState(),
      strategy: 'held-connection',
      ownership: adapter.ownership ?? 'adapter',
      providerDeadlineKnown: hardDeadline !== undefined,
      ...(expiresAt ? { expiresAt: new Date(expiresAt).toISOString() } : {}),
      ...(parkedUntil ? { parkedUntil: new Date(parkedUntil).toISOString() } : {}),
      ...(hardDeadline ? { providerExpiresAt: new Date(hardDeadline).toISOString() } : {}),
      ...(verifiedAt !== undefined ? { verifiedAt: new Date(verifiedAt).toISOString() } : {}),
    };
  }

  function clearOwner() {
    owner = undefined;
    ownerPid = undefined;
    if (localParkingMs === undefined || expiresAt || !connection?.connected) return;
    const now = Date.now();
    parkingLimit ??= now + retentionMs;
    if (parkingLimit > now) parkedUntil = Math.min(parkingLimit, now + localParkingMs);
  }

  async function stop(reason: 'closed' | 'expired' | 'lost' = 'closed') {
    if (stopping) return stopping;
    stopped = true;
    lifetime.abort();
    stopping = (async () => {
      clearInterval(sweep);
      if (reason === 'closed' && activeCalls.size) {
        await bounded(Promise.allSettled(activeCalls), SHUTDOWN_DRAIN_MS).catch(() => {});
      }
      toolLifetime.abort();
      if (acquiring) {
        try {
          await bounded(acquiring, 15_000);
        } catch {
          acquisitionFailed = true;
        }
      }
      let outcome: typeof reason | 'cleanup-failed' =
        acquisitionFailed && !managed ? 'cleanup-failed' : reason;
      const cleanup = {
        markerRemoved: true,
        transportClosed: true,
        providerReleased: !(acquisitionFailed && !managed),
      };
      if (activeCalls.size) {
        try {
          await bounded(Promise.allSettled(activeCalls), 15_000);
        } catch {
          outcome = 'cleanup-failed';
          cleanup.transportClosed = false;
        }
      }
      if (replacing) {
        try {
          await bounded(
            replacing.catch(() => {}),
            15_000,
          );
        } catch {
          outcome = 'cleanup-failed';
          cleanup.transportClosed = false;
        }
      }
      if (marker && reason !== 'lost' && adapter.ownership === 'external') {
        try {
          if (client.getState() !== 'ready')
            throw new BrowserSessionError('The marker connection is no longer available.');
          await bounded(removeMarker(AbortSignal.timeout(5000)), 5000);
        } catch {
          cleanup.markerRemoved = false;
          outcome = 'cleanup-failed';
          console.error('[pi-browser-use] could not remove the browser session marker');
        }
      }
      await closeBrowser(client, connection);
      if (pendingCleanups.size || pendingWrites.size) {
        try {
          await bounded(Promise.allSettled([...pendingCleanups, ...pendingWrites]), 15_000);
        } catch {
          outcome = 'cleanup-failed';
          cleanup.transportClosed = false;
        }
      }
      if (browserCleanupFailed) {
        cleanup.transportClosed = false;
        outcome = 'cleanup-failed';
      }
      try {
        await releaseManaged();
      } catch {
        cleanup.providerReleased = false;
        outcome = 'cleanup-failed';
        console.error(
          '[pi-browser-use] provider cleanup failed; the protected session record contains recovery metadata',
        );
      }
      try {
        if (outcome === 'cleanup-failed') {
          terminalStop = { reason: outcome, cleanup };
          await options.onStop?.(outcome, cleanup);
        } else await options.onStop?.(outcome);
      } catch {
        outcome = 'cleanup-failed';
        console.error('[pi-browser-use] could not save browser session cleanup status');
      } finally {
        stopFailed = outcome === 'cleanup-failed';
        if (server.listening) server.close();
        server.closeIdleConnections();
      }
    })();
    return stopping;
  }

  async function ensureBrowser(signal: AbortSignal) {
    if (acquisitionFailed)
      throw new BrowserSessionError(
        'Browser creation had an uncertain outcome. Inspect the provider before starting another session.',
      );
    if (!managed) {
      try {
        acquiring = (async () => {
          try {
            const acquired = await adapter.acquire(config, signal);
            if (hasKnownBrowserId(acquired)) managed = acquired;
            validateBrowserBinding(acquired, adapter.ownership);
            hardDeadline = acquired.expiresAt;
          } catch (error) {
            if (error instanceof BrowserAcquisitionError && hasKnownBrowserId(error.browser))
              managed = error.browser;
            throw error;
          } finally {
            if (managed) {
              await options.onAcquire?.(managed);
              if (stopped) await releaseManaged();
            }
          }
        })();
        await abortable(acquiring, signal);
      } catch {
        acquisitionFailed = true;
        throw new BrowserSessionError(
          'Browser creation failed; its outcome may be unknown. Inspect the provider before retrying.',
        );
      }
    }
    signal.throwIfAborted();
    if (!browserUsed) {
      const resolved = managed!.connection;
      if (adapter.ownership === 'local') prepareBrowserProfile(resolveConfig(resolved));
      // Keep the discovery transport when the acquired launch configuration is unchanged.
      if (
        !resolved.wsEndpoint &&
        !resolved.browserUrl &&
        isDeepStrictEqual(resolveConfig(resolved), resolveConfig(directConfig))
      ) {
        browserUsed = true;
        return;
      }
      replacing = (async () => {
        const nextConnection =
          resolved.wsEndpoint || resolved.browserUrl
            ? await createBrowserConnection(resolved, signal)
            : undefined;
        // Provider connections must not inherit local-launch/discovery flags.
        let nextClient: DevToolsClient | undefined;
        try {
          signal.throwIfAborted();
          if (stopped) throw new BrowserSessionError('The browser session has ended.');
          await client.close();
          nextClient = new DevToolsClient(
            nextConnection
              ? {
                  ...localConfig,
                  sessionMode: 'existing',
                  wsEndpoint: nextConnection.wsEndpoint,
                }
              : resolved,
          );
          if (nextConnection) await nextClient.connect(signal);
          signal.throwIfAborted();
          if (stopped) throw new BrowserSessionError('The browser session has ended.');
          client = nextClient;
          connection = nextConnection;
        } catch (error) {
          await closeBrowser(nextClient, nextConnection);
          throw error;
        }
      })();
      try {
        await replacing;
      } finally {
        replacing = undefined;
      }
    }
    browserUsed = true;
  }

  function shouldStopOnRelease() {
    return (
      localParkingMs !== undefined ||
      (adapter.ownership === 'external' &&
        (recoveryFailed ||
          client.getState() === 'stalled' ||
          Boolean(connection && !connection.alive)))
    );
  }

  async function recoverTools(signal: AbortSignal) {
    if (
      recoveryFailed ||
      !managed ||
      !adapter.reconnect ||
      (directExternal && !connection?.connected && !marker)
    )
      throw new BrowserSessionError(
        adapter.ownership === 'external'
          ? 'Browser tools are stalled. The previous action may have completed. Safe reattachment to the same live browser is unavailable; inspect it externally, or call browser_session with action "release" to reset the stalled session bridge before starting another session. No action was replayed.'
          : 'Browser tools are stalled. The previous action may have completed. Safe reattachment to the same live browser is unavailable; inspect it externally before explicitly starting another session. No action was replayed.',
        undefined,
        'reconnect_exhausted',
      );
    recoveryFailed = true;
    verifiedAt = undefined;
    if (hardDeadline !== undefined && hardDeadline <= Date.now())
      throw new BrowserSessionError(
        'The provider browser deadline has expired.',
        undefined,
        'session_expired',
      );
    const recoverySignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    console.error('[pi-browser-use] recovering browser tool execution (phase=recovery)');
    let cleanupOld: Promise<void> | undefined;
    replacing = (async () => {
      const reconnect = () =>
        abortable(adapter.reconnect!(managed!, recoverySignal), recoverySignal);
      const resolved = await Promise.resolve()
        .then(reconnect)
        .catch((error: unknown) => {
          recoverySignal.throwIfAborted();
          if (classifyError(error).errorCategory !== 'network_error') throw error;
          return reconnect();
        });
      recoverySignal.throwIfAborted();
      validateBrowserBinding({ ...managed!, connection: resolved });
      const oldClient = client;
      const oldConnection = connection;
      const connectBeforeClose = directExternal && Boolean(oldConnection?.connected);
      if (!connectBeforeClose) {
        await abortable(closeBrowser(oldClient, oldConnection), recoverySignal);
        recoverySignal.throwIfAborted();
      }
      let nextConnection: Awaited<ReturnType<typeof createBrowserConnection>> | undefined;
      let nextClient: DevToolsClient | undefined;
      let nextMarker = marker;
      try {
        nextConnection = await createBrowserConnection(resolved, recoverySignal);
        recoverySignal.throwIfAborted();
        if (directExternal && !marker) {
          if (!oldConnection?.connected) {
            throw new BrowserSessionError(
              'The original CDP connection was lost during recovery. No replacement browser was published.',
            );
          }
          if (
            oldConnection.remoteEndpoint &&
            nextConnection.remoteEndpoint !== oldConnection.remoteEndpoint
          ) {
            throw new BrowserSessionError('The external browser CDP endpoint changed.');
          }
        }
        nextClient = new DevToolsClient({
          ...localConfig,
          sessionMode: 'existing',
          wsEndpoint: nextConnection.wsEndpoint,
        });
        await nextClient.connect(recoverySignal);
        const pages = await nextClient.callTool('list_pages', {}, recoverySignal);
        if (pages.isError)
          throw new BrowserSessionError('Browser inspection failed after recovery.');
        if (marker) {
          const text = pages.content?.map((item) => item.text ?? '').join('\n') ?? '';
          const match = new RegExp(
            `^(\\d+): about:blank#pi-retained-session-${marker.nonce}(?: |$)`,
            'm',
          ).exec(text);
          if (!match) throw new BrowserSessionError('The original browser marker was lost.');
          const pageId = Number(match[1]);
          if (
            scriptValue(
              await nextClient.callTool(
                'evaluate_script',
                {
                  pageId,
                  function: `() => globalThis.__piBrowserRetention === ${JSON.stringify(marker.nonce)}`,
                },
                recoverySignal,
              ),
            ) !== true
          )
            throw new BrowserSessionError('The original browser marker was lost.');
          nextMarker = { ...marker, pageId };
        }
        const assertCanPublish = () => {
          recoverySignal.throwIfAborted();
          if (stopped) throw new BrowserSessionError('The browser session has ended.');
          if (!nextConnection!.alive)
            throw new BrowserSessionError(
              'The replacement CDP connection was lost before recovery completed.',
            );
          if (directExternal && !marker && !oldConnection?.connected)
            throw new BrowserSessionError(
              'The original CDP connection was lost before recovery completed. No replacement browser was published.',
            );
        };
        assertCanPublish();
        if (!isDeepStrictEqual(managed!.connection, resolved)) {
          if (options.onAcquire) {
            const persisting = Promise.resolve()
              .then(() => options.onAcquire!({ ...managed!, connection: resolved }, recoverySignal))
              .finally(() => {
                pendingWrites.delete(persisting);
                // If an in-flight rename outlasted stop()'s 15 s drain, re-persist cleanup-failed.
                if (terminalStop) {
                  void Promise.resolve()
                    .then(() => options.onStop?.(terminalStop!.reason, terminalStop!.cleanup))
                    .catch(() => {});
                }
              });
            pendingWrites.add(persisting);
            await abortable(persisting, recoverySignal);
          }
          assertCanPublish();
        }
      } catch (error) {
        await closeBrowser(nextClient, nextConnection);
        throw error;
      }
      managed!.connection = resolved;
      marker = nextMarker;
      connection = nextConnection;
      client = nextClient;
      toolLifetime = new AbortController();
      requiresPageList = true;
      refreshedSnapshots = new Set();
      recoveryFailed = false;
      if (connectBeforeClose) {
        const closing = closeBrowser(oldClient, oldConnection).finally(() => {
          pendingCleanups.delete(closing);
        });
        pendingCleanups.add(closing);
        cleanupOld = closing;
      }
    })();
    try {
      await abortable(replacing, recoverySignal);
    } catch {
      console.error('[pi-browser-use] browser tool recovery failed (phase=recovery)');
      throw new BrowserSessionError(
        adapter.ownership === 'external'
          ? 'Browser tool recovery failed. The previous action may have completed; inspect the original browser externally, or call browser_session with action "release" to reset the stalled session bridge. No action was replayed.'
          : 'Browser tool recovery failed. The previous action may have completed; inspect the original browser externally. No action was replayed.',
        undefined,
        'reconnect_exhausted',
      );
    } finally {
      // A late completion cannot start another attempt or publish a recovered session.
      void replacing
        .finally(() => {
          replacing = undefined;
        })
        .catch(() => {});
    }
    if (cleanupOld) await abortable(cleanupOld, signal);
    throw new BrowserSessionError(
      'The MCP subprocess was replaced and inspection of the same live browser succeeded. No action was replayed. Page IDs and element UIDs may have changed: call browser_list_pages, then browser_take_snapshot and inspect the actual state before continuing.',
    );
  }

  function checkBrowserConnection() {
    if (connection && !connection.alive)
      throw new BrowserSessionError(
        'The original CDP connection was lost. No replacement browser was created.',
      );
    if (hardDeadline !== undefined && hardDeadline <= Date.now())
      throw new BrowserSessionError(
        'The provider browser deadline has expired.',
        undefined,
        'session_expired',
      );
  }

  async function verify(signal: AbortSignal) {
    verifiedAt = undefined;
    checkBrowserConnection();
    if (adapter.describe && managed) {
      const description = await abortable(adapter.describe(managed, signal), signal);
      if (!description || typeof description.alive !== 'boolean')
        throw new BrowserSessionError('The browser backend returned an invalid live status.');
      validateBrowserExpiry(description.expiresAt);
      if (!description.alive)
        throw new BrowserSessionError(
          'The original browser is no longer alive. Start a new session explicitly.',
        );
      if (description.expiresAt !== undefined) hardDeadline = description.expiresAt;
    }
    if (hardDeadline !== undefined && hardDeadline <= Date.now())
      throw new BrowserSessionError(
        'The provider browser deadline has expired.',
        undefined,
        'session_expired',
      );
    if (marker) {
      const snapshot = await client.callTool('take_snapshot', { pageId: marker.pageId }, signal);
      const text = snapshot.content?.map((item) => item.text ?? '').join('\n') ?? '';
      if (snapshot.isError || !text.includes(`Pi live browser marker: ${marker.nonce}`))
        throw new BrowserSessionError(
          'The original live browser was lost. Profile restoration is not live-session recovery.',
        );
    }
    verifiedAt = Date.now();
  }

  async function removeMarker(signal: AbortSignal) {
    if (!marker) return;
    await client.removeSessionMarker(marker.pageId, marker.nonce, signal);
    marker = undefined;
    verifiedAt = undefined;
  }

  async function dispatch(
    input: Record<string, unknown>,
    signal: AbortSignal,
    requestSignal = signal,
  ): Promise<unknown> {
    signal.throwIfAborted();
    if (stopped) throw new BrowserSessionError('The browser session has ended.');
    const action = input.action;
    if (action === 'attach') {
      if (typeof input.owner !== 'string' || !/^[a-f0-9]{64}$/.test(input.owner))
        throw new BrowserSessionError('Invalid browser session client.');
      if (
        input.pid !== undefined &&
        (!Number.isSafeInteger(input.pid) || (input.pid as number) < 1)
      )
        throw new BrowserSessionError('Invalid browser session client process.');
      if (ownerExited()) clearOwner();
      if (owner && owner !== input.owner)
        throw new BrowserSessionError(
          'This browser session is already in use by another client.',
          undefined,
          'session_busy',
        );
      if ((expiresAt && expiresAt <= Date.now()) || (parkedUntil && parkedUntil <= Date.now()))
        throw new BrowserSessionError(
          'The retained browser has expired.',
          undefined,
          'session_expired',
        );
      const returning = attachedOnce && (expiresAt !== undefined || parkedUntil !== undefined);
      if (returning) await verify(signal);
      signal.throwIfAborted();
      if (owner !== input.owner && browserUsed) {
        requiresPageList = true;
        refreshedSnapshots = new Set();
      }
      owner = input.owner;
      ownerPid = input.pid as number | undefined;
      resumed = returning;
      parkedUntil = undefined;
      attachedOnce = true;
      lastSeen = Date.now();
      // Keep the deadline until explicit release, including a subsequent client crash.
      return status();
    }
    if (!owner || input.owner !== owner)
      throw new BrowserSessionError('Browser session client is not attached.');
    lastSeen = Date.now();
    if (action === 'heartbeat') return {};
    if (action === 'detach') {
      clearOwner();
      if (!parkedUntil && (!expiresAt || expiresAt <= Date.now()))
        await stop(expiresAt ? 'expired' : 'closed');
      return {};
    }
    if (action === 'retain') {
      if (!browserUsed)
        throw new BrowserSessionError('Use the browser before requesting live-page retention.');
      await verify(signal);
      if (!marker && !connection) {
        const nonce = randomBytes(24).toString('hex');
        const url = `about:blank#pi-retained-session-${nonce}`;
        const result = await client.callTool(
          'new_page',
          { url: 'about:blank', background: true },
          signal,
        );
        const text =
          result.content
            ?.filter((item) => item.type === 'text')
            .map((item) => item.text)
            .join('\n') ?? '';
        const match = /^(\d+): about:blank \[selected\]/m.exec(text);
        if (result.isError || !match)
          throw new BrowserSessionError(
            'Could not establish live-browser identity; retention was not enabled.',
          );
        marker = { pageId: Number(match[1]), nonce };
        verifiedAt = undefined;
        scriptValue(
          await client.callTool(
            'evaluate_script',
            {
              pageId: marker.pageId,
              function: `() => { history.replaceState(null, "", ${JSON.stringify(url)}); globalThis.__piBrowserRetention = ${JSON.stringify(nonce)}; document.body.textContent = ${JSON.stringify(`Pi live browser marker: ${nonce}`)}; return true; }`,
            },
            signal,
          ),
        );
      }
      // Repeated retain is idempotent, not an unbounded renewal mechanism.
      let effective = expiresAt ?? Date.now() + retentionMs;
      if (adapter.retain && managed && !expiresAt) {
        const retained = await abortable(adapter.retain(managed, effective, signal), signal);
        if (!retained || retained.expiresAt === undefined)
          throw new BrowserSessionError('The browser backend returned no retention deadline.');
        validateBrowserExpiry(retained.expiresAt);
        effective = Math.min(effective, retained.expiresAt);
      }
      if (hardDeadline !== undefined) effective = Math.min(effective, hardDeadline);
      if (!Number.isFinite(effective) || effective <= Date.now())
        throw new BrowserSessionError(
          'The provider cannot retain this browser beyond its current deadline.',
        );
      signal.throwIfAborted();
      expiresAt = effective;
      return status();
    }
    if (action === 'release') {
      if (shouldStopOnRelease()) {
        await stop();
        if (stopFailed)
          throw new BrowserSessionError(
            'The browser session stopped with incomplete cleanup.',
            undefined,
            'session_cleanup_partial',
          );
        return { state: 'released' };
      }
      expiresAt = undefined;
      await removeMarker(signal);
      return status();
    }
    if (action === 'tools') return client.listAllTools(signal);
    if (action === 'call') {
      if (
        typeof input.name !== 'string' ||
        !input.args ||
        typeof input.args !== 'object' ||
        Array.isArray(input.args)
      )
        throw new BrowserSessionError('Invalid browser tool request.');
      const callLifetime = toolLifetime;
      const toolDeadline = AbortSignal.timeout(50_000);
      const executionSignal = AbortSignal.any([signal, callLifetime.signal, toolDeadline]);
      try {
        if (recoveryFailed || client.getState() === 'stalled') await recoverTools(signal);
        await ensureBrowser(executionSignal);
        checkBrowserConnection();
        if (marker || connection) {
          const age = verifiedAt === undefined ? Infinity : Date.now() - verifiedAt;
          if (age < 0 || age >= VERIFICATION_FRESHNESS_MS || (marker && !connection))
            await verify(executionSignal);
        }
        await client.ensureReady(executionSignal);
        executionSignal.throwIfAborted();
      } catch (error) {
        signal.throwIfAborted();
        throw new BrowserToolNotDispatched(error);
      }
      const executingClient = client;
      const name = input.name;
      const args = input.args as Record<string, unknown>;
      const listsPages = name === 'list_pages' || name === 'new_page';
      if (requiresPageList && !listsPages)
        throw new BrowserSessionError(
          'This action was not dispatched. Call browser_list_pages and take a fresh snapshot before using page or element identifiers.',
          undefined,
          'stale_page_state',
        );
      const pageId = typeof args.pageId === 'number' ? args.pageId : undefined;
      if (
        refreshedSnapshots &&
        (args.uid !== undefined ||
          args.from_uid !== undefined ||
          args.to_uid !== undefined ||
          args.elements !== undefined ||
          (name === 'evaluate_script' && Array.isArray(args.args) && args.args.length > 0)) &&
        (pageId === undefined || !refreshedSnapshots.has(pageId))
      )
        throw new BrowserSessionError(
          'This action was not dispatched. Call browser_take_snapshot with the current pageId before using element identifiers.',
          undefined,
          'stale_page_state',
        );
      const snapshots = refreshedSnapshots;
      return () => {
        executionSignal.throwIfAborted();
        const operation = executingClient.callTool(
          name,
          args,
          AbortSignal.any([requestSignal, callLifetime.signal, toolDeadline]),
        );
        activeCalls.add(operation);
        const finish = () => {
          activeCalls.delete(operation);
          abortStalledTools(executingClient, callLifetime);
        };
        void operation.then((result) => {
          if (
            !result.isError &&
            !requestSignal.aborted &&
            !callLifetime.signal.aborted &&
            callLifetime === toolLifetime &&
            owner === input.owner &&
            snapshots === refreshedSnapshots
          ) {
            if (listsPages) requiresPageList = false;
            if (snapshots && name === 'take_snapshot' && pageId !== undefined) {
              if (snapshots.size >= 128) snapshots.clear();
              snapshots.add(pageId);
            }
          }
          finish();
        }, finish);
        return operation;
      };
    }
    throw new BrowserSessionError('Unknown browser session operation.');
  }

  const server = createServer(async (req, res) => {
    if (
      req.method !== 'POST' ||
      req.url !== '/' ||
      req.headers.origin ||
      req.headers.authorization !== `Bearer ${token}`
    ) {
      res.writeHead(403).end();
      return;
    }
    const abort = new AbortController();
    const requestSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(OPERATION_MS)]);
    const signal = AbortSignal.any([requestSignal, lifetime.signal]);
    let phase = 'queue';
    res.once('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > MAX_BYTES)
          throw new BrowserSessionError('Browser session request is too large.');
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new BrowserSessionError('Invalid browser session request.');
      if (input.action === 'status') {
        res.end(JSON.stringify({ result: status() }));
        return;
      }
      if (owner && input.owner === owner) lastSeen = Date.now();
      const isToolCall = input.action === 'call';
      if (isToolCall && pendingToolCalls >= MAX_TOOL_CALLS)
        throw new BrowserSessionError(
          'Browser session is busy (8 pending tool calls). This action was not dispatched. Wait for active operations before retrying.',
          undefined,
          'session_busy',
        );
      if (isToolCall) pendingToolCalls++;
      const admittedLifetime = toolLifetime;
      const abortedAtAdmission = admittedLifetime.signal.aborted;
      const execute = async () => {
        signal.throwIfAborted();
        if (
          isToolCall &&
          (admittedLifetime !== toolLifetime ||
            (!abortedAtAdmission && admittedLifetime.signal.aborted))
        )
          throw new BrowserSessionError(
            'The browser connection changed while this request was queued. This action was not dispatched. Call browser_list_pages and browser_take_snapshot before continuing.',
            undefined,
            'stale_page_state',
          );
        phase = 'execution';
        try {
          const prepared = await dispatch(input, signal, requestSignal);
          return { result: isToolCall ? (prepared as () => Promise<unknown>)() : prepared };
        } finally {
          abortStalledTools(client, admittedLifetime);
        }
      };
      const prepare = () =>
        scheduleOperation(preparation, undefined, signal, execute).then(({ result }) => result);
      const args = input.args as Record<string, unknown> | undefined;
      const pageId =
        isToolCall &&
        typeof input.name === 'string' &&
        toolConcurrency[input.name] === 'page' &&
        Number.isSafeInteger(args?.pageId) &&
        !recoveryFailed &&
        client.getState() !== 'stalled' &&
        !admittedLifetime.signal.aborted
          ? (args!.pageId as number)
          : undefined;
      // Match MCP's page/exclusive ordering before dispatch so queued calls remain cancellable.
      const work = (
        input.action === 'heartbeat' ||
        (input.action === 'detach' && localParkingMs === undefined && expiresAt === undefined) ||
        (input.action === 'release' && shouldStopOnRelease())
          ? dispatch(input, signal)
          : scheduleOperation(scheduled, pageId, signal, prepare)
      ).finally(() => {
        if (isToolCall) pendingToolCalls--;
      });
      const result = await abortable(work, requestSignal);
      const body = JSON.stringify({ result });
      if (Buffer.byteLength(body) > MAX_BYTES)
        throw new BrowserSessionError('Browser result exceeded the session transport limit.');
      res.end(body);
    } catch (error) {
      if (!(error instanceof BrowserSessionError || error instanceof BrowserToolNotDispatched))
        console.error(
          `[pi-browser-use] browser session operation failed (phase=${phase}, category=${classifyError(error).errorCategory})`,
        );
      res.statusCode = 409;
      res.end(
        JSON.stringify({
          ...(error instanceof BrowserSessionError || error instanceof BrowserToolNotDispatched
            ? {
                error: error.message,
                ...(error.upstreamMessage ? { cause: error.upstreamMessage } : {}),
                ...(error.code ? { code: error.code } : {}),
                ...classifyError(error),
              }
            : describeToolError(
                'Browser session operation',
                error,
                'The action may have completed. Inspect the original page before retrying.',
              )),
        }),
      );
    }
  });
  server.requestTimeout = OPERATION_MS;
  server.headersTimeout = 10_000;
  const sweep = setInterval(() => {
    if (stopped || sweepScheduled) return;
    sweepScheduled = true;
    void scheduleOperation(preparation, undefined, lifetime.signal, async () => {
      if (!attachedOnce && Date.now() - startedAt < OPERATION_MS) return;
      // Heartbeats track client liveness; they never extend the retention deadline.
      if (owner && (ownerExited() || Date.now() - lastSeen > 30_000)) clearOwner();
      const expired = hardDeadline !== undefined && Date.now() >= hardDeadline;
      if (connection && !connection.alive) await stop('lost');
      else if (expired || (!owner && Date.now() >= (expiresAt ?? parkedUntil ?? 0)))
        await stop(expired || expiresAt || parkedUntil ? 'expired' : 'closed');
      else if (!owner && marker && !connection) {
        try {
          await bounded(
            verify(AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])),
            5000,
          );
        } catch {
          await stop('lost');
        }
      }
    })
      .catch(() => {
        if (!stopped) console.error('[pi-browser-use] browser session expiry cleanup failed');
      })
      .finally(() => {
        sweepScheduled = false;
      });
  }, 1000);
  try {
    await client.connect(startupSignal);
    const port = await listenOnReachablePort(server, startupSignal);
    return { port, stop };
  } catch (error) {
    await stop('lost');
    throw error;
  }
}
