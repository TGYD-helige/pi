import { resolve } from 'node:path';
import { agentToolErrorResult, withAgentToolErrors } from '@amaster.ai/pi-shared';
import { isProjectTrusted } from '@amaster.ai/pi-shared/settings';
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { ChatBridge } from './bridge.js';
import { loadChannelConfig, updateLocalChannelConfig } from './config.js';
import {
  acquireBridgeLock,
  BridgeLockBusyError,
  type BridgeLockHandle,
  defaultPersistentStateDir,
  inspectBridgeLock,
  PersistentFeishuStateStore,
} from './persistent-state.js';
import { ChannelRegistry } from './registry.js';
import type { ChannelAdapter, ChannelConfig, ChannelMessage, IncomingMessage } from './types.js';

type NotifyParams = {
  action: 'send' | 'list' | 'list-adapters' | 'list-routes' | 'test';
  adapter?: string;
  recipient?: string;
  text?: string;
  source?: string;
  json?: string;
  payloadMode?: 'envelope' | 'raw';
  method?: string;
  contentType?: string;
};

type CaptureWaiter = {
  adapter: string;
  captureToken?: string;
  callback: (result: { ok: boolean; message?: IncomingMessage; error?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
};

type AdapterConnectionState = {
  state: 'connected' | 'connecting' | 'disconnected' | 'error';
  updatedAt: string;
  connectedAt?: string;
  error?: string;
};

type ChannelRuntimeContext = {
  cwd: string;
  ui: Pick<ExtensionContext['ui'], 'notify' | 'setStatus'>;
  isProjectTrusted?: () => boolean;
};

type ChannelSendEvent = ChannelMessage & {
  config?: ChannelConfig;
  cwd?: string;
  callback?: (result: { ok: boolean; error?: string }) => void;
};

const RECONNECT_DELAYS_MS = [1_000, 3_000, 10_000];
const RECONNECT_STABLE_RESET_MS = 60_000;

function enumSchema(values: string[], description: string): unknown {
  return Type.Union(
    values.map((value) => Type.Literal(value)),
    { description },
  );
}

export default function piChannelsExtension(pi: ExtensionAPI): void {
  const registerTool = (tool: ToolDefinition) =>
    pi.registerTool({
      ...tool,
      execute: withAgentToolErrors(
        tool,
        pi,
        'pi-channels',
        'Delivery may have completed. Inspect delivery state before retrying.',
      ),
    });

  const registry = new ChannelRegistry();
  let bridge: ChatBridge | null = null;
  let cliBridgeLock: BridgeLockHandle | null = null;
  let cliLockEpoch = 0;
  let sessionCwd = process.cwd();
  let sessionCtx: ChannelRuntimeContext | null = null;
  let currentCtx: ChannelRuntimeContext | null = null;
  let configFingerprint = '';
  let configReloading = false;
  let connectedAt: string | undefined;
  let lastError: string | undefined;
  let adapterStates: Record<string, AdapterConnectionState> = {};
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectResetTimer: ReturnType<typeof setTimeout> | undefined;
  const captureWaiters = new Set<CaptureWaiter>();

  const log = (event: string, data?: Record<string, unknown>, level = 'INFO') => {
    if (event === 'wecom-server-disconnected' || event === 'wecom-client-error') {
      const error = typeof data?.error === 'string' ? data.error : event;
      const adapter = typeof data?.adapter === 'string' ? data.adapter : undefined;
      lastError = error;
      connectedAt = undefined;
      if (adapter) {
        adapterStates = {
          ...adapterStates,
          [adapter]: {
            state: 'error',
            updatedAt: new Date().toISOString(),
            error,
          },
        };
      }
      scheduleReconnect(event, error);
    }
    if (level === 'ERROR') console.error('[pi-channels]', event, data ?? {});
    else if (process.env.DEBUG?.includes('pi-channels'))
      console.error('[pi-channels]', event, data ?? {});
  };
  registry.setLogger(log);

  registry.setOnIncoming(async (message) => {
    pi.events.emit('channel:receive', message);
    const captured = notifyCaptureWaiters(message);
    autoFillEmptyRouteRecipient(sessionCwd, isProjectTrusted(currentCtx), message, log);
    if (captured) return;
    const turn = bridge?.isActive() ? channelIncomingTurn(message) : undefined;
    if (turn) pi.events.emit('channel:turn', turn);
    if (bridge?.isActive()) await bridge.handleMessage(message);
  });

  async function releaseCliBridgeLock(): Promise<void> {
    const handle = cliBridgeLock;
    cliBridgeLock = null;
    if (!handle) return;
    await handle.release().catch(() => undefined);
  }

  async function claimCliBridgeLock(
    stateDir: string,
    cwd: string,
    adapterName: string,
    epoch: number,
  ): Promise<
    | { status: 'acquired' }
    | { status: 'busy'; pid: number }
    | { status: 'stale' }
    | { status: 'error'; error: string }
  > {
    let handle: BridgeLockHandle;
    try {
      handle = await acquireBridgeLock({ stateDir, cwd, adapterName });
    } catch (error) {
      if (error instanceof BridgeLockBusyError) {
        return { status: 'busy', pid: error.ownerPid };
      }
      return {
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (epoch !== cliLockEpoch) {
      await handle.release().catch(() => undefined);
      return { status: 'stale' };
    }
    const previous = cliBridgeLock;
    cliBridgeLock = handle;
    if (previous) {
      await previous.release().catch(() => undefined);
    }
    return { status: 'acquired' };
  }

  async function resolvePersistentBridgeInfo(
    config: ChannelConfig | undefined,
    cwd: string,
    projectTrusted: boolean,
  ) {
    const adapterName = config?.bridge?.persistentAdapter?.trim() || 'feishu';
    const stateDir = defaultPersistentStateDir(cwd, config?.bridge?.stateDir, { projectTrusted });
    const lock = await inspectBridgeLock(stateDir, adapterName);
    const ownedBySelf =
      cliBridgeLock !== null &&
      lock.running &&
      lock.metadata?.pid === cliBridgeLock.metadata.pid &&
      lock.metadata?.nonce === cliBridgeLock.metadata.nonce;
    const delegated =
      !ownedBySelf &&
      (config?.bridge?.mode === 'persistent' || lock.running || lock.unknown === true);
    return { adapterName, stateDir, lock, delegated, ownedBySelf };
  }

  async function applyChannelConfig(
    ctx: ChannelRuntimeContext,
    reason: string,
    force = false,
  ): Promise<Array<{ adapter: string; error: string }>> {
    if (configReloading) return registry.getErrors();
    configReloading = true;
    try {
      sessionCwd = ctx.cwd;
      const projectTrusted = isProjectTrusted(ctx);
      const config = loadChannelConfig(ctx.cwd, projectTrusted);
      const nextFingerprint = JSON.stringify(config);
      if (!force && nextFingerprint === configFingerprint && !lastError)
        return registry.getErrors();
      configFingerprint = nextFingerprint;
      adapterStates = Object.fromEntries(
        Object.keys(config.adapters ?? {}).map((adapter) => [
          adapter,
          {
            state: 'connecting',
            updatedAt: new Date().toISOString(),
          } satisfies AdapterConnectionState,
        ]),
      );

      const epoch = ++cliLockEpoch;
      bridge?.stop();
      bridge = null;
      await registry.loadConfig(config, ctx.cwd);
      await releaseCliBridgeLock();
      if (epoch !== cliLockEpoch) return registry.getErrors();
      log(reason === 'session_start' ? 'session_start' : 'config_reload', {
        reason,
        cwd: ctx.cwd,
        adapters: Object.keys(config.adapters ?? {}),
        routes: Object.keys(config.routes ?? {}),
        registry: registry.list(),
      });
      bridge = new ChatBridge(config.bridge, ctx.cwd, registry);
      const extraErrors: Array<{ adapter: string; error: string }> = [];
      if (config.bridge?.enabled) {
        const persistent = await resolvePersistentBridgeInfo(config, ctx.cwd, projectTrusted);
        if (epoch !== cliLockEpoch) return registry.getErrors();
        const startOtherAdapters = async () => {
          let startedOther = false;
          for (const name of Object.keys(config.adapters ?? {})) {
            if (name === persistent.adapterName) continue;
            const loaded = registry.getAdapter(name);
            if (!loaded?.start || loaded.direction === 'outgoing') continue;
            await registry.startListening(name);
            startedOther = true;
          }
          if (startedOther && epoch === cliLockEpoch) bridge?.start();
        };

        const persistentAdapter = registry.getAdapter(persistent.adapterName);
        const hasIncomingPersistentAdapter = Boolean(
          persistentAdapter?.start && persistentAdapter.direction !== 'outgoing',
        );

        if (persistent.delegated) {
          log('persistent-bridge-delegated', {
            adapter: persistent.adapterName,
            mode: config.bridge.mode ?? 'cli',
            daemonRunning: persistent.lock.running,
            ...(persistent.lock.unknown ? { lockUnknown: true } : {}),
            ...(persistent.lock.metadata?.pid ? { pid: persistent.lock.metadata.pid } : {}),
          });
          if (persistent.lock.unknown && hasIncomingPersistentAdapter) {
            extraErrors.push({
              adapter: persistent.adapterName,
              error: `Bridge lock state is unreadable; refusing to start "${persistent.adapterName}" listener.`,
            });
          }
          await startOtherAdapters();
        } else {
          let claimedLock = false;
          if (hasIncomingPersistentAdapter) {
            const claim = await claimCliBridgeLock(
              persistent.stateDir,
              ctx.cwd,
              persistent.adapterName,
              epoch,
            );
            if (claim.status === 'stale') return registry.getErrors();
            if (claim.status === 'acquired') {
              claimedLock = true;
            } else if (claim.status === 'busy') {
              log('persistent-bridge-delegated', {
                adapter: persistent.adapterName,
                mode: config.bridge.mode ?? 'cli',
                daemonRunning: true,
                pid: claim.pid,
              });
              await startOtherAdapters();
            } else {
              log(
                'persistent-bridge-lock-failed',
                {
                  adapter: persistent.adapterName,
                  mode: config.bridge.mode ?? 'cli',
                },
                'ERROR',
              );
              extraErrors.push({ adapter: persistent.adapterName, error: claim.error });
              await startOtherAdapters();
            }
          }
          if (!hasIncomingPersistentAdapter || claimedLock) {
            try {
              await registry.startListening();
              if (epoch !== cliLockEpoch) {
                await registry.stopAll();
                if (claimedLock) await releaseCliBridgeLock();
                return registry.getErrors();
              }
              if (
                claimedLock &&
                registry.getErrors().some((item) => item.adapter === persistent.adapterName)
              ) {
                await releaseCliBridgeLock();
              }
              bridge.start();
            } catch (startError) {
              if (claimedLock) await releaseCliBridgeLock();
              throw startError;
            }
          }
        }
      }

      const errors = [...registry.getErrors(), ...extraErrors];
      lastError = errors.map((item) => `${item.adapter}: ${item.error}`).join('; ') || undefined;
      connectedAt = errors.length === 0 ? new Date().toISOString() : undefined;
      adapterStates = adapterStatesForRegistry(config, errors, connectedAt);
      if (errors.length === 0) scheduleReconnectAttemptReset();
      for (const error of errors) {
        ctx.ui.notify(`pi-channels: ${error.adapter}: ${error.error}`, 'warning');
      }
      ctx.ui.setStatus?.(
        'pi-channels',
        `channels: ${registry.list().filter((item) => item.type === 'adapter').length}`,
      );
      return errors;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      connectedAt = undefined;
      throw error;
    } finally {
      configReloading = false;
    }
  }

  pi.on('session_start', async (_event: unknown, ctx: ExtensionContext) => {
    sessionCtx = ctx;
    sessionCwd = ctx.cwd;
    if (sessionAutostartDisabled()) {
      log('session_start_skipped', {
        reason: 'PI_CHANNELS_DISABLE_SESSION_AUTOSTART',
        cwd: ctx.cwd,
      });
      return;
    }
    currentCtx = ctx;
    await applyChannelConfig(ctx, 'session_start', false);
  });

  pi.on('session_shutdown', async (_event: unknown, ctx: ExtensionContext) => {
    cliLockEpoch += 1;
    sessionCtx = null;
    currentCtx = null;
    connectedAt = undefined;
    lastError = undefined;
    clearReconnectTimers();
    adapterStates = Object.fromEntries(
      Object.keys(adapterStates).map((adapter) => [
        adapter,
        {
          state: 'disconnected',
          updatedAt: new Date().toISOString(),
        } satisfies AdapterConnectionState,
      ]),
    );
    rejectCaptureWaiters('pi-channels session is shutting down.');
    bridge?.stop();
    bridge = null;
    await registry.stopAll();
    await releaseCliBridgeLock();
    ctx.ui.setStatus?.('pi-channels', undefined);
  });

  pi.registerCommand('channel', {
    description:
      'Manage pi channels: /channel [list|reload|bridge on|bridge off|bridge status|bridge bind <chatId> [sessionFile]|bridge unbind <chatId>]',
    handler: async (args: string | undefined, ctx: ExtensionContext) => {
      const tokens = (args ?? '').trim().split(/\s+/).filter(Boolean);
      if (tokens[0] === 'reload') {
        await applyChannelConfig(ctx, 'command', true);
        ctx.ui.notify('pi-channels config reloaded.', 'info');
        return;
      }
      if (tokens[0] === 'bridge') {
        const projectTrusted = isProjectTrusted(ctx);
        const config = loadChannelConfig(ctx.cwd, projectTrusted);
        const persistent = await resolvePersistentBridgeInfo(config, ctx.cwd, projectTrusted);
        if (tokens[1] === 'bind') {
          const bindMatch = (args ?? '')
            .trim()
            .match(/^bridge\s+bind(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/);
          const chatId = bindMatch?.[1]?.trim();
          const explicitFile = bindMatch?.[2]?.trim();
          const sessionManager = (
            ctx as ExtensionContext & {
              sessionManager?: {
                getSessionFile?: () => string | undefined;
                getSessionId?: () => string;
              };
            }
          ).sessionManager;
          const sessionFile = explicitFile
            ? resolve(ctx.cwd, explicitFile)
            : sessionManager?.getSessionFile?.();
          if (!chatId || !sessionFile) {
            ctx.ui.notify(
              'Usage: /channel bridge bind <chatId> [sessionFile] (sessionFile defaults to the current persisted session).',
              'warning',
            );
            return;
          }
          const store = new PersistentFeishuStateStore(persistent.stateDir, persistent.adapterName);
          const sessionId = explicitFile ? chatId : sessionManager?.getSessionId?.() || chatId;
          const binding = await store.setBinding({ chatId, sessionId, sessionFile });
          ctx.ui.notify(`Bound Feishu chat "${binding.chatId}" -> ${binding.sessionFile}`, 'info');
          return;
        }
        if (tokens[1] === 'unbind') {
          const chatId = tokens[2]?.trim();
          if (!chatId) {
            ctx.ui.notify('Usage: /channel bridge unbind <chatId>', 'warning');
            return;
          }
          const store = new PersistentFeishuStateStore(persistent.stateDir, persistent.adapterName);
          const removed = await store.removeBinding(chatId);
          ctx.ui.notify(
            removed
              ? `Unbound Feishu chat "${chatId}".`
              : `No persistent binding found for "${chatId}".`,
            'info',
          );
          return;
        }
        if (!bridge) {
          ctx.ui.notify('pi-channels bridge is not initialized.', 'warning');
          return;
        }
        if (tokens[1] === 'on') {
          bridge.start();
          ctx.ui.notify('pi-channels bridge started.', 'info');
          return;
        }
        if (tokens[1] === 'off') {
          bridge.stop();
          ctx.ui.notify('pi-channels bridge stopped.', 'info');
          return;
        }
        const stats = bridge.stats();
        const lines = [
          `Bridge active: ${stats.active}`,
          `Sessions: ${stats.sessions}`,
          `Active prompts: ${stats.activePrompts}`,
          `Queued: ${stats.queued}`,
        ];
        if (persistent.delegated) {
          const store = new PersistentFeishuStateStore(persistent.stateDir, persistent.adapterName);
          const persisted = await store.read().catch(() => undefined);
          lines.push(
            `Persistent mode (${persistent.adapterName}): ${
              persistent.lock.running
                ? `running (pid ${persistent.lock.metadata?.pid ?? 'unknown'})`
                : persistent.lock.unknown
                  ? 'unknown (lock unreadable)'
                  : 'stopped'
            }`,
          );
          if (persisted) {
            lines.push(`Persistent bindings: ${Object.keys(persisted.bindings).length}`);
            lines.push(`Persisted deliveries: ${Object.keys(persisted.deliveries).length}`);
          }
        }
        ctx.ui.notify(lines.join('\n'), 'info');
        return;
      }

      const items = registry.list();
      ctx.ui.notify(
        items.length
          ? items
              .map((item) =>
                item.type === 'route'
                  ? `${item.name}${item.label ? ` (${item.label})` : ''} route -> ${item.target}`
                  : `${item.name} adapter (${item.direction})`,
              )
              .join('\n')
          : 'No channels configured.',
        'info',
      );
    },
  });

  registerTool({
    name: 'notify',
    label: 'Channel',
    description:
      'Send messages through configured pi channels. Supports native Feishu, DingTalk, WeCom, and webhooks. Use configured adapter names or route aliases. A chat mention such as @local:channels_dingtalk:ops means route alias "ops" on the DingTalk adapter; @local:channels alone selects the plugin, not a send target.',
    parameters: Type.Object({
      action: enumSchema(
        ['send', 'list', 'list-adapters', 'list-routes', 'test'],
        'Action to perform',
      ) as never,
      adapter: Type.Optional(Type.String({ description: 'Adapter name or route alias.' })),
      recipient: Type.Optional(Type.String({ description: 'Recipient id. Optional for routes.' })),
      text: Type.Optional(Type.String({ description: 'Text to send.' })),
      source: Type.Optional(Type.String({ description: 'Source label.' })),
      json: Type.Optional(Type.String({ description: 'Raw JSON payload for webhook raw mode.' })),
      payloadMode: Type.Optional(enumSchema(['envelope', 'raw'], 'Webhook payload mode') as never),
      method: Type.Optional(Type.String({ description: 'Webhook HTTP method override.' })),
      contentType: Type.Optional(Type.String({ description: 'Webhook Content-Type override.' })),
    }) as never,
    async execute(_toolCallId: string, rawParams: unknown, signal: AbortSignal) {
      const params = rawParams as NotifyParams;
      if (
        params.action === 'list' ||
        params.action === 'list-adapters' ||
        params.action === 'list-routes'
      ) {
        const items = registry.list();
        const filteredItems = items.filter((item) => {
          if (params.action === 'list-adapters') return item.type === 'adapter';
          if (params.action === 'list-routes') return item.type === 'route';
          return true;
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: filteredItems.length
                ? filteredItems
                    .map((item) =>
                      item.type === 'route'
                        ? `- ${item.name}${item.label ? ` (${item.label})` : ''} route -> ${item.target}`
                        : `- ${item.name} adapter (${item.direction})`,
                    )
                    .join('\n')
                : emptyListMessage(params.action),
            },
          ],
          details: undefined,
        };
      }

      if (!params.adapter)
        return {
          ...agentToolErrorResult({
            code: 'adapter_required',
            message: 'Specify an adapter or route before sending.',
          }),
          details: undefined,
        };
      const adapterName = normalizeAdapterName(params.adapter, params.recipient, registry.list());
      if (!adapterName.ok)
        return {
          ...agentToolErrorResult({ code: 'invalid_adapter', message: adapterName.error }),
          details: undefined,
        };

      let rawBody: unknown;
      if (params.json) {
        try {
          rawBody = JSON.parse(params.json);
        } catch {
          return {
            ...agentToolErrorResult({
              code: 'invalid_payload_json',
              message:
                'The request was rejected before sending. Provide valid JSON in the json field.',
            }),
            details: undefined,
          };
        }
      }

      const webhook: ChannelMessage['webhook'] = {};
      if (params.method) webhook.method = params.method;
      if (params.contentType) webhook.contentType = params.contentType;

      const text =
        params.action === 'test' ? `pi-channels test: ${new Date().toISOString()}` : params.text;

      const message: ChannelMessage = {
        adapter: adapterName.value,
        recipient: adapterName.recipient ?? params.recipient ?? '',
        payloadMode: params.payloadMode ?? (params.json ? 'raw' : 'envelope'),
        ...(Object.keys(webhook).length > 0 ? { webhook } : {}),
      };
      if (text !== undefined) message.text = text;
      if (params.action === 'test') message.source = 'channel:test';
      else if (params.source !== undefined) message.source = params.source;
      if (rawBody !== undefined) message.rawBody = rawBody;
      const result = await registry.send(message, signal);
      if (!result.ok)
        return {
          content: [{ type: 'text' as const, text: `Failed: ${result.error}` }],
          details: undefined,
          structuredContent: result,
          isError: true,
        };
      return textToolResult(
        `Sent via "${adapterName.value}"${params.recipient ? ` to ${params.recipient}` : ''}.`,
      );
    },
  });

  pi.events.on('channel:send', (raw: unknown) => {
    const data = raw as ChannelSendEvent;
    const { callback, config, cwd, ...message } = data;
    void ensureSendAdapter(message, config, cwd)
      .then((ensureResult) => (ensureResult.ok ? registry.send(message) : ensureResult))
      .then((result) => callback?.(result))
      .catch((error) =>
        callback?.({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
  });

  pi.events.on('channel:ensure-listening', (raw: unknown) => {
    const data = raw as {
      adapter?: unknown;
      config?: ChannelConfig;
      cwd?: unknown;
      callback?: (result: { ok: boolean; error?: string }) => void;
    };
    const adapter = typeof data.adapter === 'string' ? data.adapter.trim() : '';
    if (!adapter) {
      data.callback?.({ ok: false, error: 'adapter is required' });
      return;
    }
    void ensureListeningAdapter(
      adapter,
      data.config,
      typeof data.cwd === 'string' ? data.cwd : undefined,
    )
      .then((result) => data.callback?.(result))
      .catch((error) =>
        data.callback?.({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  });

  pi.events.on('channel:register', (raw: unknown) => {
    const data = raw as {
      name?: string;
      adapter?: ChannelAdapter;
      callback?: (ok: boolean) => void;
    };
    if (!data.name || !data.adapter) {
      data.callback?.(false);
      return;
    }
    registry.register(data.name, data.adapter);
    data.callback?.(true);
  });

  pi.events.on('channel:remove', (raw: unknown) => {
    const data = raw as { name?: string; callback?: (ok: boolean) => void };
    data.callback?.(data.name ? registry.unregister(data.name) : false);
  });

  pi.events.on('channel:list', (raw: unknown) => {
    const data = raw as { callback?: (items: ReturnType<ChannelRegistry['list']>) => void };
    data.callback?.(registry.list());
  });

  pi.events.on('channel:status', (raw: unknown) => {
    const data = raw as {
      callback?: (result: {
        ok: boolean;
        active: boolean;
        cwd?: string;
        connectedAt?: string;
        error?: string;
        errors: Array<{ adapter: string; error: string }>;
        items: ReturnType<ChannelRegistry['list']>;
        bridgeActive: boolean;
        adapterStates: Record<string, AdapterConnectionState>;
      }) => void;
    };
    const errors = registry.getErrors();
    const error = errors.map((item) => `${item.adapter}: ${item.error}`).join('; ') || lastError;
    data.callback?.({
      ok: Boolean(currentCtx) && errors.length === 0 && !lastError,
      active: Boolean(currentCtx),
      ...(currentCtx ? { cwd: sessionCwd } : {}),
      ...(connectedAt ? { connectedAt } : {}),
      ...(error ? { error } : {}),
      errors,
      items: registry.list(),
      bridgeActive: Boolean(bridge?.isActive()),
      adapterStates,
    });
  });

  pi.events.on('channel:capture', (raw: unknown) => {
    const data = raw as {
      adapter?: unknown;
      captureToken?: unknown;
      timeoutMs?: unknown;
      callback?: (result: { ok: boolean; message?: IncomingMessage; error?: string }) => void;
    };
    if (!currentCtx) {
      data.callback?.({ ok: false, error: 'pi-channels session is not active.' });
      return;
    }
    const adapter = typeof data.adapter === 'string' ? data.adapter.trim() : '';
    if (!adapter) {
      data.callback?.({ ok: false, error: 'adapter is required' });
      return;
    }
    const timeoutMs =
      typeof data.timeoutMs === 'number' && Number.isFinite(data.timeoutMs)
        ? Math.max(5_000, Math.min(120_000, Math.floor(data.timeoutMs)))
        : 60_000;
    const captureToken =
      typeof data.captureToken === 'string' && data.captureToken.trim()
        ? data.captureToken.trim()
        : undefined;
    let waiter: CaptureWaiter;
    const cleanup = () => {
      clearTimeout(waiter.timer);
      captureWaiters.delete(waiter);
    };
    waiter = {
      adapter,
      ...(captureToken ? { captureToken } : {}),
      callback: (result) => {
        cleanup();
        data.callback?.(result);
      },
      timer: setTimeout(() => {
        cleanup();
        data.callback?.({
          ok: false,
          error: `等待群消息超时，请在 ${Math.round(timeoutMs / 1000)} 秒内给机器人发送消息`,
        });
      }, timeoutMs),
    };
    captureWaiters.add(waiter);
  });

  pi.events.on('channel:reload', (raw: unknown) => {
    const data = raw as {
      reason?: string;
      force?: boolean;
      cwd?: unknown;
      callback?: (result: { ok: boolean; error?: string }) => void;
    };
    const ctx = currentCtx ?? sessionCtx ?? channelContextFromReload(data);
    if (!ctx) {
      data.callback?.({ ok: false, error: 'pi-channels session is not active.' });
      return;
    }
    currentCtx = ctx;
    sessionCwd = ctx.cwd;
    void applyChannelConfig(ctx, data.reason ?? 'event', data.force !== false)
      .then((errors) =>
        data.callback?.(
          errors.length > 0
            ? {
                ok: false,
                error: errors.map((item) => `${item.adapter}: ${item.error}`).join('; '),
              }
            : { ok: true },
        ),
      )
      .catch((error) => {
        data.callback?.({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  });

  function notifyCaptureWaiters(message: IncomingMessage): boolean {
    let captured = false;
    for (const waiter of [...captureWaiters]) {
      if (waiter.adapter !== message.adapter) continue;
      if (waiter.captureToken && !message.text.includes(waiter.captureToken)) continue;
      captured = true;
      waiter.callback({ ok: true, message });
    }
    return captured;
  }

  async function ensureSendAdapter(
    message: ChannelMessage,
    config: ChannelConfig | undefined,
    cwd: string | undefined,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!config) return { ok: true };
    sessionCwd = cwd?.trim() || sessionCwd;
    registry.loadRoutes(config);
    const resolved = registry.resolveTarget(message.adapter, message.recipient);
    await registry.ensureAdapter(resolved.adapter, config, sessionCwd);
    const error = registry.getErrors().find((item) => item.adapter === resolved.adapter);
    if (error) return { ok: false, error: error.error };
    adapterStates = {
      ...adapterStates,
      [resolved.adapter]: {
        state: 'connected',
        updatedAt: new Date().toISOString(),
        connectedAt: new Date().toISOString(),
      },
    };
    return { ok: true };
  }

  async function ensureListeningAdapter(
    adapter: string,
    config: ChannelConfig | undefined,
    cwd: string | undefined,
  ): Promise<{ ok: boolean; error?: string }> {
    const targetCwd = cwd?.trim() || sessionCwd;
    const sameWorkspace = !currentCtx || resolve(targetCwd) === resolve(currentCtx.cwd);
    const projectTrusted = sameWorkspace && isProjectTrusted(currentCtx);
    let effectiveConfig: ChannelConfig;
    if (!config) {
      effectiveConfig = loadChannelConfig(targetCwd, projectTrusted);
    } else if (
      config.bridge?.mode !== undefined &&
      config.bridge.persistentAdapter !== undefined &&
      config.bridge.stateDir !== undefined
    ) {
      effectiveConfig = config;
    } else {
      const loaded = loadChannelConfig(targetCwd, projectTrusted);
      effectiveConfig = {
        ...config,
        ...(loaded.bridge || config.bridge
          ? { bridge: { ...loaded.bridge, ...config.bridge } }
          : {}),
      };
    }
    const epoch = cliLockEpoch;
    const persistent = await resolvePersistentBridgeInfo(
      effectiveConfig,
      targetCwd,
      projectTrusted,
    );
    if (epoch !== cliLockEpoch) {
      return { ok: false, error: 'pi-channels session is shutting down.' };
    }
    if (persistent.delegated && adapter === persistent.adapterName) {
      log('persistent-bridge-delegated', {
        adapter,
        reason: 'ensure-listening',
        daemonRunning: persistent.lock.running,
        ...(persistent.lock.unknown ? { lockUnknown: true } : {}),
      });
      if (persistent.lock.unknown) {
        const unknownErr = `Bridge lock state is unreadable; refusing to start "${adapter}" listener.`;
        adapterStates = {
          ...adapterStates,
          [adapter]: {
            state: 'error',
            updatedAt: new Date().toISOString(),
            error: unknownErr,
          },
        };
        return { ok: false, error: unknownErr };
      }
      return { ok: true };
    }
    if (config) {
      sessionCwd = targetCwd;
      registry.loadRoutes(config);
      const ensureError = await registry.ensureAdapter(adapter, config, sessionCwd);
      if (ensureError) {
        adapterStates = {
          ...adapterStates,
          [adapter]: {
            state: 'error',
            updatedAt: new Date().toISOString(),
            error: ensureError,
          },
        };
        return { ok: false, error: ensureError };
      }
    }
    const loaded = registry.getAdapter(adapter);
    if (!loaded) {
      const loadError = registry.getErrors().find((item) => item.adapter === adapter)?.error;
      return { ok: false, error: loadError ?? `No adapter "${adapter}"` };
    }
    const needsLock =
      adapter === persistent.adapterName &&
      !persistent.ownedBySelf &&
      Boolean(loaded.start && loaded.direction !== 'outgoing');
    let claimedEnsureLock = false;
    if (needsLock) {
      const claim = await claimCliBridgeLock(
        persistent.stateDir,
        targetCwd,
        persistent.adapterName,
        epoch,
      );
      if (claim.status === 'stale') {
        return { ok: false, error: 'pi-channels session is shutting down.' };
      }
      if (claim.status === 'busy') {
        log('persistent-bridge-delegated', {
          adapter,
          reason: 'ensure-listening',
          daemonRunning: true,
          pid: claim.pid,
        });
        return { ok: true };
      }
      if (claim.status === 'error') {
        log('persistent-bridge-lock-failed', { adapter, reason: 'ensure-listening' }, 'ERROR');
        adapterStates = {
          ...adapterStates,
          [adapter]: {
            state: 'error',
            updatedAt: new Date().toISOString(),
            error: claim.error,
          },
        };
        return { ok: false, error: claim.error };
      }
      claimedEnsureLock = true;
    }
    try {
      await registry.startListening(adapter);
      if (epoch !== cliLockEpoch) {
        await registry.stopAll();
        if (claimedEnsureLock) await releaseCliBridgeLock();
        return { ok: false, error: 'pi-channels session is shutting down.' };
      }
    } catch (error) {
      if (claimedEnsureLock) await releaseCliBridgeLock();
      throw error;
    }
    const error = registry
      .getErrors()
      .find((item) => item.adapter === adapter && item.error.startsWith('Failed to start:'));
    if (claimedEnsureLock && error) {
      await releaseCliBridgeLock();
    }
    if (!config) {
      return error ? { ok: false, error: error.error } : { ok: true };
    }
    adapterStates = {
      ...adapterStates,
      [adapter]: error
        ? {
            state: 'error',
            updatedAt: new Date().toISOString(),
            error: error.error,
          }
        : {
            state: 'connected',
            updatedAt: new Date().toISOString(),
            connectedAt: new Date().toISOString(),
          },
    };
    return error ? { ok: false, error: error.error } : { ok: true };
  }

  function rejectCaptureWaiters(error: string): void {
    for (const waiter of [...captureWaiters]) {
      waiter.callback({ ok: false, error });
    }
  }

  function scheduleReconnect(event: string, error: string): void {
    const ctx = currentCtx;
    if (!ctx || reconnectTimer) return;
    clearReconnectResetTimer();
    const nextAttempt = reconnectAttempts + 1;
    if (nextAttempt > RECONNECT_DELAYS_MS.length) {
      log('channel_reconnect_exhausted', { event, error, attempts: reconnectAttempts }, 'WARN');
      return;
    }
    reconnectAttempts = nextAttempt;
    const delayMs = RECONNECT_DELAYS_MS[nextAttempt - 1] ?? RECONNECT_DELAYS_MS.at(-1)!;
    log('channel_reconnect_scheduled', { event, error, attempt: nextAttempt, delayMs }, 'WARN');
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      const activeCtx = currentCtx;
      if (!activeCtx) return;
      void applyChannelConfig(activeCtx, 'reconnect', true).catch((reconnectError) => {
        log(
          'channel_reconnect_failed',
          {
            attempt: nextAttempt,
            error:
              reconnectError instanceof Error ? reconnectError.message : String(reconnectError),
          },
          'ERROR',
        );
      });
    }, delayMs);
  }

  function scheduleReconnectAttemptReset(): void {
    clearReconnectResetTimer();
    reconnectResetTimer = setTimeout(() => {
      reconnectAttempts = 0;
      reconnectResetTimer = undefined;
    }, RECONNECT_STABLE_RESET_MS);
  }

  function clearReconnectTimers(): void {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    clearReconnectResetTimer();
  }

  function clearReconnectResetTimer(): void {
    if (reconnectResetTimer) clearTimeout(reconnectResetTimer);
    reconnectResetTimer = undefined;
  }
}

function channelContextFromReload(data: { cwd?: unknown }): ChannelRuntimeContext | null {
  const cwd = typeof data.cwd === 'string' && data.cwd.trim() ? data.cwd.trim() : '';
  if (!cwd) return null;
  return {
    cwd,
    ui: {
      notify: () => undefined,
      setStatus: () => undefined,
    },
  };
}

function sessionAutostartDisabled(): boolean {
  return /^(1|true|yes)$/i.test(process.env.PI_CHANNELS_DISABLE_SESSION_AUTOSTART ?? '');
}

function adapterStatesForRegistry(
  config: ChannelConfig,
  errors: Array<{ adapter: string; error: string }>,
  connectedAt: string | undefined,
): Record<string, AdapterConnectionState> {
  const updatedAt = new Date().toISOString();
  const errorsByAdapter = new Map(errors.map((error) => [error.adapter, error.error]));
  return Object.fromEntries(
    Object.keys(config.adapters ?? {}).map((adapter) => {
      const error = errorsByAdapter.get(adapter);
      return [
        adapter,
        error
          ? { state: 'error', updatedAt, error }
          : {
              state: 'connected',
              updatedAt,
              ...(connectedAt ? { connectedAt } : {}),
            },
      ] satisfies [string, AdapterConnectionState];
    }),
  );
}

function channelIncomingTurn(message: IncomingMessage):
  | {
      sessionId: string;
      adapter: string;
      recipient: string;
      userMessage: string;
      title: string;
      createdAt: string;
    }
  | undefined {
  const text = message.text.trim();
  if (!text) return undefined;
  const sessionId = recipientFromIncoming(message);
  if (!sessionId) return undefined;
  return {
    sessionId,
    adapter: message.adapter,
    recipient: sessionId,
    userMessage: text,
    title: displayNameFromIncoming(message) ?? sessionId,
    createdAt: new Date().toISOString(),
  };
}

function autoFillEmptyRouteRecipient(
  cwd: string,
  projectTrusted: boolean,
  message: { adapter: string; sender: string; metadata?: Record<string, unknown> },
  log: (event: string, data?: Record<string, unknown>, level?: string) => void,
): void {
  const recipient = recipientFromIncoming(message);
  if (!recipient) return;
  const displayName = displayNameFromIncoming(message);

  try {
    let filledRoute: string | undefined;
    const updated = updateLocalChannelConfig(
      cwd,
      (config) => {
        const routes = config.routes ?? {};
        const fillableRoutes = Object.entries(routes).filter(
          ([, route]) => route.adapter === message.adapter && !trimToUndefined(route.recipient),
        );
        const captureRoutes = fillableRoutes.filter(([, route]) => route.capture === true);
        const routesToFill = captureRoutes.length > 0 ? captureRoutes : fillableRoutes;
        if (routesToFill.length !== 1) return config;

        const [routeName, route] = routesToFill[0]!;
        filledRoute = routeName;
        return {
          ...config,
          routes: {
            ...routes,
            [routeName]: {
              ...route,
              recipient,
              capture: false,
              ...(displayName && !trimToUndefined(route.name) ? { name: displayName } : {}),
            },
          },
        } satisfies ChannelConfig;
      },
      projectTrusted,
    );

    if (updated && filledRoute) {
      log('route_recipient_auto_filled', {
        route: filledRoute,
        adapter: message.adapter,
        recipient,
      });
    }
  } catch (error) {
    log(
      'route_recipient_auto_fill_failed',
      {
        adapter: message.adapter,
        error: error instanceof Error ? error.message : String(error),
      },
      'ERROR',
    );
  }
}

function displayNameFromIncoming(message: {
  metadata?: Record<string, unknown>;
}): string | undefined {
  const metadata = message.metadata ?? {};
  return trimToUndefined(
    typeof metadata.chatName === 'string'
      ? metadata.chatName
      : typeof metadata.groupName === 'string'
        ? metadata.groupName
        : undefined,
  );
}

function recipientFromIncoming(message: {
  adapter: string;
  sender: string;
  metadata?: Record<string, unknown>;
}): string | undefined {
  const metadata = message.metadata ?? {};
  if (message.adapter === 'feishu') {
    return trimToUndefined(typeof metadata.chatId === 'string' ? metadata.chatId : undefined);
  }
  if (message.adapter === 'wecom') {
    return (
      firstStringMetadata(metadata, ['chatId', 'groupId', 'conversationId', 'roomId']) ??
      trimToUndefined(message.sender.split(':')[0])
    );
  }
  return trimToUndefined(message.sender);
}

function trimToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function firstStringMetadata(
  metadata: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = metadata[key];
    const trimmed = trimToUndefined(typeof value === 'string' ? value : undefined);
    if (trimmed) return trimmed;
  }
  return undefined;
}

function emptyListMessage(action: NotifyParams['action']): string {
  if (action === 'list-adapters') return 'No channel adapters configured.';
  if (action === 'list-routes') return 'No channel routes configured.';
  return 'No channels configured.';
}

function normalizeAdapterName(
  value: string,
  recipient: string | undefined,
  items: ReturnType<ChannelRegistry['list']>,
): { ok: true; value: string; recipient?: string } | { ok: false; error: string } {
  const trimmed = value.trim();
  const trimmedRecipient = recipient?.trim();
  const routeSelector = /^@?local:channels_([\w.-]+):([\w.-]+)$/.exec(trimmed);
  if (routeSelector) {
    const adapterName = routeSelector[1]!;
    const routeName = routeSelector[2]!;
    return normalizeProviderRoute(adapterName, routeName, items);
  }
  const splitRouteSelector = /^@?local:channels_([\w.-]+)$/.exec(trimmed);
  if (splitRouteSelector) {
    const adapterName = splitRouteSelector[1]!;
    if (!trimmedRecipient) {
      return {
        ok: false,
        error: `Channel route mentions must include a route, for example @local:channels_${adapterName}:ops.`,
      };
    }
    return normalizeProviderRoute(adapterName, trimmedRecipient, items, true);
  }
  if (/^@?local:channels[:/][\w.-]+$/.test(trimmed)) {
    return {
      ok: false,
      error:
        'Channel route mentions must include the provider, for example @local:channels_wecom:ops.',
    };
  }
  if (trimmed !== '@local:channels' && trimmed !== 'local:channels') {
    if (trimmedRecipient) {
      const route = items.find(
        (item) =>
          item.type === 'route' && item.name === trimmedRecipient && item.adapter === trimmed,
      );
      if (route) return { ok: true, value: route.name, recipient: '' };
    }
    return { ok: true, value: trimmed };
  }

  const routes = items.filter((item) => item.type === 'route');
  if (routes.length > 0) {
    return {
      ok: false,
      error: `@local:channels selects the plugin, not a route. Use one of these channel route mentions: ${routes
        .map((item) => `@local:channels_${item.adapter ?? 'adapter'}:${item.name}`)
        .join(', ')}.`,
    };
  }

  const adapters = items.filter((item) => item.type === 'adapter');
  if (adapters.length === 1) {
    return {
      ok: false,
      error: `@local:channels selects the plugin, not a recipient. Use adapter "${adapters[0]!.name}" with a recipient.`,
    };
  }
  return {
    ok: false,
    error:
      '@local:channels selects the plugin, not a send target. Run notify with action "list" and use an adapter name or route alias.',
  };
}

function normalizeProviderRoute(
  adapterName: string,
  routeName: string,
  items: ReturnType<ChannelRegistry['list']>,
  clearRecipient = false,
): { ok: true; value: string; recipient?: string } | { ok: false; error: string } {
  const route = items.find((item) => item.type === 'route' && item.name === routeName);
  if (route) {
    if (route.adapter && route.adapter !== adapterName) {
      return {
        ok: false,
        error: `Channel route "${routeName}" uses adapter "${route.adapter}", not "${adapterName}".`,
      };
    }
    return { ok: true, value: route.name, ...(clearRecipient ? { recipient: '' } : {}) };
  }
  const routes = items.filter((item) => item.type === 'route');
  return {
    ok: false,
    error: routes.length
      ? `Unknown channel route "${routeName}". Use one of: ${routes
          .map((item) => `local:channels_${item.adapter ?? 'adapter'}:${item.name}`)
          .join(', ')}.`
      : `Unknown channel route "${routeName}". No routes are configured.`,
  };
}

function textToolResult(text: string): {
  content: Array<{ type: 'text'; text: string }>;
  details: undefined;
} {
  return { content: [{ type: 'text', text }], details: undefined };
}
