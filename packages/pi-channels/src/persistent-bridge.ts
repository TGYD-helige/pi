import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createFeishuAdapter } from './adapters/feishu.js';
import {
  type BridgeRunResult,
  channelSessionFilePath,
  channelSessionId,
  cleanupBridgeAttachments,
  formatBridgeErrorReply,
  resolveDefaultBridgeModel,
  resolveDefaultBridgeProvider,
  runBridgePrompt,
} from './bridge.js';
import { loadChannelConfig } from './config.js';
import {
  acquireBridgeLock,
  type BridgeLockHandle,
  clearActiveWorker,
  defaultPersistentStateDir,
  PersistentFeishuStateStore,
  type PersistentSessionBinding,
  reapOrphanedWorkers,
  recordActiveWorker,
} from './persistent-state.js';
import type {
  BridgeConfig,
  ChannelAdapter,
  ChannelConfig,
  FeishuAdapterConfig,
  IncomingAttachment,
  IncomingMessage,
} from './types.js';

export type PersistentBridgeLogLevel = 'INFO' | 'WARN' | 'ERROR';

export type PersistentBridgeLogger = (
  event: string,
  data?: Record<string, unknown>,
  level?: PersistentBridgeLogLevel,
) => void;

export interface SessionWorkerRequest {
  cwd: string;
  sessionId: string;
  sessionFile: string;
  prompt: string;
  attachments?: IncomingAttachment[];
  timeoutMs: number;
  model: string | null;
  provider: string | null;
  piBin: string;
  env: Record<string, string>;
  extensions: string[];
  signal: AbortSignal;
  onSpawn?: (pid: number) => void;
}

export interface SessionWorkerPort {
  runTurn(request: SessionWorkerRequest): Promise<BridgeRunResult>;
}

export const defaultPiCliSessionWorker: SessionWorkerPort = {
  async runTurn(request) {
    if (request.signal.aborted) {
      return { ok: false, response: '(aborted)', error: 'Aborted' };
    }
    await mkdir(dirname(request.sessionFile), { recursive: true });
    return runBridgePrompt({
      cwd: request.cwd,
      prompt: request.prompt,
      ...(request.attachments ? { attachments: request.attachments } : {}),
      sessionFile: request.sessionFile,
      timeoutMs: request.timeoutMs,
      model: request.model,
      provider: request.provider,
      piBin: request.piBin,
      env: request.env,
      extensions: request.extensions,
      signal: request.signal,
      ...(request.onSpawn ? { onSpawn: request.onSpawn } : {}),
    });
  },
};

export interface PersistentFeishuBridgeOptions {
  cwd: string;
  adapterName?: string;
  adapter: ChannelAdapter;
  bridgeConfig?: BridgeConfig;
  stateDir?: string;
  stateStore?: PersistentFeishuStateStore;
  worker?: SessionWorkerPort;
  shutdownTimeoutMs?: number;
  replyTimeoutMs?: number;
  log?: PersistentBridgeLogger;
  checkProcessAlive?: (pid: number) => boolean;
}

export interface PersistentBridgeStats {
  running: boolean;
  adapterName: string;
  stateDir: string;
  sessions: number;
  activePrompts: number;
  queued: number;
  duplicatesSkipped: number;
}

type QueuedDelivery = {
  admissionSeq: number;
  deliveryKey: string;
  chatId: string;
  sessionId: string;
  sessionFile: string;
  message: IncomingMessage;
};

type WorkerSessionState = {
  queue: QueuedDelivery[];
  processing: boolean;
  abortController: AbortController | undefined;
  runDone: Promise<void> | undefined;
};

const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_QUEUE_PER_SENDER = 5;
const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_REPLY_TIMEOUT_MS = 30_000;

export function deliveryDeduplicationKey(message: IncomingMessage): {
  key: string;
  messageId?: string;
  eventId?: string;
} {
  const metadata = message.metadata ?? {};
  const messageId = nonEmptyString(metadata.messageId);
  const eventId = nonEmptyString(metadata.eventId);
  if (messageId) {
    return {
      key: `${message.adapter}:msg:${messageId}`,
      messageId,
      ...(eventId ? { eventId } : {}),
    };
  }
  if (eventId) {
    return {
      key: `${message.adapter}:evt:${eventId}`,
      eventId,
    };
  }
  const createTime =
    metadata.createTime !== undefined && metadata.createTime !== null
      ? String(metadata.createTime)
      : '';
  const digest = createHash('sha256')
    .update(`${message.adapter}\0${message.sender}\0${createTime}\0${message.text}`)
    .digest('hex')
    .slice(0, 24);
  return { key: `${message.adapter}:hash:${digest}` };
}

/**
 * Standalone, opt-in persistent Feishu bridge that owns one Feishu connection
 * independently of any interactive Pi CLI process, routes inbound messages to
 * their bound (or deterministic) session files, and persists deduplication state
 * across WebSocket reconnects and bridge restarts.
 */
export class PersistentFeishuBridge {
  readonly cwd: string;
  readonly adapterName: string;
  readonly stateDir: string;
  readonly stateStore: PersistentFeishuStateStore;

  private readonly adapter: ChannelAdapter;
  private readonly worker: SessionWorkerPort;
  private readonly config: Required<
    Pick<
      BridgeConfig,
      | 'timeoutMs'
      | 'maxQueuePerSender'
      | 'maxConcurrent'
      | 'model'
      | 'provider'
      | 'piBin'
      | 'commands'
      | 'env'
      | 'extensions'
    >
  >;
  private readonly shutdownTimeoutMs: number;
  private readonly replyTimeoutMs: number;
  private readonly log?: PersistentBridgeLogger;
  private readonly checkProcessAlive?: (pid: number) => boolean;

  private lockHandle: BridgeLockHandle | null = null;
  private pendingDrain: Promise<void> | null = null;
  private pendingLockRelease: Promise<void> | null = null;
  private lockReleaseInFlight: Promise<void> | null = null;
  private stopController: AbortController | null = null;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopRequested = false;
  private running = false;
  private activeCount = 0;
  private duplicatesSkipped = 0;
  private nextAdmissionSeq = 0;
  // Keyed by normalized sessionFile path so concurrent turns never write the same .jsonl file.
  private readonly sessions = new Map<string, WorkerSessionState>();
  private readonly resets = new Map<string, Promise<void>>();
  private readonly inflightHandlers = new Set<Promise<void>>();

  constructor(options: PersistentFeishuBridgeOptions) {
    this.cwd = resolve(options.cwd);
    this.adapterName = options.adapterName?.trim() || 'feishu';
    this.stateDir = defaultPersistentStateDir(
      this.cwd,
      options.stateDir ?? options.bridgeConfig?.stateDir,
    );
    this.stateStore =
      options.stateStore ?? new PersistentFeishuStateStore(this.stateDir, this.adapterName);
    this.adapter = options.adapter;
    this.worker = options.worker ?? defaultPiCliSessionWorker;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.replyTimeoutMs = options.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS;
    if (options.log) this.log = options.log;
    if (options.checkProcessAlive) this.checkProcessAlive = options.checkProcessAlive;

    const cfg = options.bridgeConfig ?? {};
    if (
      cfg.maxConcurrent !== undefined &&
      (!Number.isInteger(cfg.maxConcurrent) || cfg.maxConcurrent < 1)
    ) {
      throw new Error(
        `Invalid bridge.maxConcurrent (${String(cfg.maxConcurrent)}): expected a positive integer.`,
      );
    }
    this.config = {
      timeoutMs: cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxQueuePerSender: cfg.maxQueuePerSender ?? DEFAULT_MAX_QUEUE_PER_SENDER,
      maxConcurrent: cfg.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
      model: cfg.model ?? null,
      provider: cfg.provider ?? null,
      piBin: cfg.piBin ?? '',
      commands: cfg.commands ?? true,
      env: cfg.env ?? {},
      extensions: cfg.extensions ?? [],
    };
  }

  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.running) return;
    if (!this.adapter.start || !this.adapter.send) {
      throw new Error(
        `Persistent bridge adapter "${this.adapterName}" must support both incoming and outgoing messages.`,
      );
    }

    this.stopRequested = false;
    const pendingStart = this.performStart().finally(() => {
      if (this.startPromise === pendingStart) {
        this.startPromise = null;
      }
    });
    this.startPromise = pendingStart;
    return pendingStart;
  }

  private async performStart(): Promise<void> {
    if (this.stopPromise) {
      await this.stopPromise.catch(() => undefined);
    }
    if (this.pendingDrain) {
      throw new Error(
        `Persistent bridge for "${this.adapterName}" is still draining a previous shutdown.`,
      );
    }
    if (this.pendingLockRelease || this.lockHandle) {
      await this.waitForLockRelease();
    }
    if (this.stopRequested) {
      return;
    }

    this.lockHandle = await acquireBridgeLock({
      stateDir: this.stateDir,
      cwd: this.cwd,
      adapterName: this.adapterName,
      ...(this.checkProcessAlive ? { checkAlive: this.checkProcessAlive } : {}),
    });

    try {
      const reapedWorkers = await reapOrphanedWorkers(this.stateDir, this.adapterName, {
        ...(this.checkProcessAlive ? { checkAlive: this.checkProcessAlive } : {}),
      });
      if (reapedWorkers > 0) {
        this.emitLog('persistent-bridge-reaped-orphaned-workers', { count: reapedWorkers });
      }
      const interrupted = await this.stateStore.markInterruptedOnStartup();
      if (interrupted > 0) {
        this.emitLog('persistent-bridge-recovered-interrupted', { count: interrupted });
      }
      if (this.stopRequested) {
        // stop() is already awaiting startPromise and will release the lock cleanly.
        return;
      }
      this.stopController = new AbortController();
      this.running = true;
      await this.adapter.start!((message) => {
        const normalized: IncomingMessage = { ...message, adapter: this.adapterName };
        this.track(this.handleIncoming(normalized));
      });
      if (this.stopRequested) {
        // stop() is already awaiting startPromise and will abort/drain any admitted turns
        // before stopping the adapter and releasing the lock.
        return;
      }
      this.emitLog('persistent-bridge-started', {
        adapter: this.adapterName,
        stateDir: this.stateDir,
        pid: process.pid,
      });
    } catch (error) {
      this.running = false;
      this.stopController?.abort();
      this.stopController = null;
      await this.adapter.stop?.().catch(() => undefined);
      await this.releaseLockHandle().catch(() => undefined);
      throw error;
    }
  }

  private releaseLockHandle(): Promise<void> {
    if (!this.lockReleaseInFlight) {
      this.lockReleaseInFlight = this.performLockRelease().finally(() => {
        this.lockReleaseInFlight = null;
      });
    }
    return this.lockReleaseInFlight;
  }

  private async performLockRelease(): Promise<void> {
    if (!this.lockHandle) {
      this.pendingLockRelease = null;
      return;
    }
    const handle = this.lockHandle;
    await handle.release();
    if (this.lockHandle === handle) {
      this.lockHandle = null;
      this.pendingLockRelease = null;
    }
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    if (this.stopPromise) return this.stopPromise;
    if (this.pendingDrain && !this.running && !this.startPromise) {
      // Previous shutdown timed out and workers are still draining; keep the lock until they settle.
      return;
    }
    if (!this.running && !this.lockHandle && !this.startPromise) return;
    const pendingStop = this.performStop().finally(() => {
      if (this.stopPromise === pendingStop) {
        this.stopPromise = null;
      }
    });
    this.stopPromise = pendingStop;
    return pendingStop;
  }

  private async performStop(): Promise<void> {
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }
    const wasRunning = this.running;
    this.running = false;
    this.stopController?.abort();

    // Abort in-flight turns and clear queued items before closing the adapter so no turn
    // races to send a reply on a stopped adapter, and await queued cleanup/status writes.
    const activeRuns: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      session.abortController?.abort();
      if (session.runDone) activeRuns.push(session.runDone);
      for (const queued of session.queue.splice(0)) {
        activeRuns.push(
          cleanupBridgeAttachments(queued.message.attachments).catch(() => undefined),
        );
        activeRuns.push(
          this.markDeliveryStatus(
            queued.deliveryKey,
            'interrupted',
            'Bridge stopped while queued',
          ).catch(() => undefined),
        );
      }
    }

    const pending = [...activeRuns, ...this.inflightHandlers, ...this.resets.values()];
    let drainTimedOut = false;
    const drainAll = pending.length > 0 ? Promise.allSettled(pending) : undefined;
    if (drainAll) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        drainTimedOut = await Promise.race([
          drainAll.then(() => false),
          new Promise<boolean>((resolveDelay) => {
            timer = setTimeout(() => resolveDelay(true), this.shutdownTimeoutMs);
            timer.unref();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    if (wasRunning) {
      try {
        await this.adapter.stop?.();
      } catch {
        this.emitLog(
          'persistent-bridge-adapter-stop-failed',
          { adapter: this.adapterName },
          'ERROR',
        );
      }
    }

    this.sessions.clear();
    this.stopController = null;

    if (drainTimedOut && drainAll) {
      this.emitLog(
        'persistent-bridge-shutdown-timeout',
        { adapter: this.adapterName, activePrompts: this.activeCount },
        'ERROR',
      );
      // Keep the lock until in-flight workers settle so a replacement bridge cannot write the same session file.
      // Propagate lock-release failures to any current or subsequent waitForLockRelease() caller.
      const drainWait: Promise<void> = drainAll.then(
        () => undefined,
        () => undefined,
      );
      this.pendingDrain = drainWait;
      const releaseWait: Promise<void> = drainWait.then(async () => {
        if (this.pendingDrain === drainWait) {
          this.pendingDrain = null;
        }
        await this.releaseLockHandle();
      });
      // Prevent unhandledRejection if no caller awaits waitForLockRelease(), while retaining rejection for waiters.
      releaseWait.catch(() => undefined);
      this.pendingLockRelease = releaseWait;
      return;
    }

    await this.releaseLockHandle();
    this.emitLog('persistent-bridge-stopped', { adapter: this.adapterName });
  }

  hasActiveLock(): boolean {
    return this.lockHandle !== null;
  }

  async waitForLockRelease(): Promise<void> {
    if (this.stopPromise) {
      await this.stopPromise;
    }
    if (this.pendingDrain) {
      await this.pendingDrain;
    }
    if (this.pendingLockRelease) {
      const pending = this.pendingLockRelease;
      try {
        await pending;
        return;
      } catch (error) {
        if (this.pendingLockRelease === pending) {
          this.pendingLockRelease = null;
        }
        throw error;
      }
    }
    if (!this.running && !this.startPromise && !this.stopPromise && this.lockHandle) {
      await this.releaseLockHandle();
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  stats(): PersistentBridgeStats {
    let queued = 0;
    for (const session of this.sessions.values()) queued += session.queue.length;
    return {
      running: this.running,
      adapterName: this.adapterName,
      stateDir: this.stateDir,
      sessions: this.sessions.size,
      activePrompts: this.activeCount,
      queued,
      duplicatesSkipped: this.duplicatesSkipped,
    };
  }

  async bindSession(
    chatId: string,
    sessionFile: string,
    sessionId?: string,
  ): Promise<PersistentSessionBinding> {
    const cleanChatId = chatId.trim();
    const cleanFile = resolve(this.cwd, sessionFile.trim());
    if (!cleanChatId) throw new Error('chatId is required to bind a session.');
    return this.stateStore.setBinding({
      chatId: cleanChatId,
      sessionId: sessionId?.trim() || cleanChatId,
      sessionFile: cleanFile,
    });
  }

  async unbindSession(chatId: string): Promise<boolean> {
    return this.stateStore.removeBinding(chatId.trim());
  }

  /** Wait until all currently tracked inbound handlers and active session worker turns settle. */
  async waitForIdle(): Promise<void> {
    while (true) {
      const pending: Promise<unknown>[] = [...this.inflightHandlers, ...this.resets.values()];
      for (const session of this.sessions.values()) {
        if (session.runDone) pending.push(session.runDone);
      }
      if (pending.length === 0 && this.activeCount === 0) {
        const hasQueued = [...this.sessions.values()].some((s) => s.queue.length > 0);
        if (!hasQueued) return;
      }
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  async handleIncoming(message: IncomingMessage): Promise<void> {
    if (!this.running) {
      await cleanupBridgeAttachments(message.attachments);
      return;
    }

    const text = message.text.trim();
    const hasImage = Boolean(
      message.attachments?.some((attachment) => attachment.type === 'image'),
    );
    if (!text && !hasImage) {
      await cleanupBridgeAttachments(message.attachments);
      return;
    }

    const dedup = deliveryDeduplicationKey(message);
    const chatId = channelSessionId(message) ?? message.sender;
    const defaultSessionFile = channelSessionFilePath(this.cwd, message, chatId);

    // Atomically deduplicate + resolve route + persist BEFORE triggering any side effect.
    let admission:
      | { accepted: false }
      | {
          accepted: true;
          sessionId: string;
          sessionFile: string;
          boundKey?: string;
          boundSessionFile?: string;
          boundRevision?: string;
          boundBridgeOwned?: boolean;
        };
    try {
      admission = await this.stateStore.update((state) => {
        if (state.deliveries[dedup.key]) {
          return { accepted: false as const };
        }
        if (dedup.eventId && state.seenEventIds[dedup.eventId]) {
          return { accepted: false as const };
        }
        const senderBinding = state.bindings[message.sender];
        const chatBinding = state.bindings[chatId];
        const binding = senderBinding ?? chatBinding;
        const boundKey = senderBinding ? message.sender : chatBinding ? chatId : undefined;
        const sessionId = binding?.sessionId ?? chatId;
        const sessionFile = resolve(binding?.sessionFile ?? defaultSessionFile);
        const now = new Date().toISOString();
        state.deliveries[dedup.key] = {
          key: dedup.key,
          ...(dedup.messageId ? { messageId: dedup.messageId } : {}),
          ...(dedup.eventId ? { eventId: dedup.eventId } : {}),
          chatId,
          sender: message.sender,
          sessionId,
          sessionFile,
          status: 'accepted',
          receivedAt: now,
          updatedAt: now,
        };
        if (dedup.eventId) {
          state.seenEventIds[dedup.eventId] = now;
        }
        return {
          accepted: true as const,
          sessionId,
          sessionFile,
          ...(boundKey && binding
            ? {
                boundKey,
                boundSessionFile: binding.sessionFile,
                boundRevision: binding.revision ?? binding.updatedAt,
                ...(binding.bridgeOwned ? { boundBridgeOwned: true } : {}),
              }
            : {}),
        };
      });
    } catch (error) {
      await cleanupBridgeAttachments(message.attachments);
      throw error;
    }

    if (!admission.accepted) {
      this.duplicatesSkipped += 1;
      this.emitLog('persistent-bridge-duplicate-skipped', {
        key: dedup.key,
        chatId,
      });
      await cleanupBridgeAttachments(message.attachments);
      return;
    }

    if (!this.running) {
      await this.markDeliveryStatus(
        dedup.key,
        'interrupted',
        'Bridge stopped during admission',
      ).catch(() => undefined);
      await cleanupBridgeAttachments(message.attachments);
      return;
    }

    const sessionKey = resolve(admission.sessionFile);
    const builtInReply = await this.handleBuiltInCommand(
      text,
      sessionKey,
      admission.sessionFile,
      chatId,
      message,
      admission.boundKey,
      admission.boundSessionFile,
      admission.boundRevision,
      admission.boundBridgeOwned,
    );
    if (builtInReply !== null) {
      let replySent = false;
      try {
        if (!this.running) {
          await this.markDeliveryStatus(
            dedup.key,
            'interrupted',
            'Bridge stopped before command reply',
          ).catch(() => undefined);
          return;
        }
        await this.sendReply(message, builtInReply);
        replySent = true;
      } catch (error) {
        await this.markDeliveryStatus(dedup.key, 'failed', safeErrorMessage(error)).catch(
          () => undefined,
        );
        throw error;
      } finally {
        await cleanupBridgeAttachments(message.attachments);
      }
      if (replySent) {
        await this.markDeliveryStatus(dedup.key, 'replied').catch(() => {
          this.emitLog(
            'persistent-bridge-status-write-failed',
            { key: dedup.key, adapter: this.adapterName },
            'ERROR',
          );
        });
      }
      return;
    }

    if (!this.running) {
      await this.markDeliveryStatus(
        dedup.key,
        'interrupted',
        'Bridge stopped before enqueueing',
      ).catch(() => undefined);
      await cleanupBridgeAttachments(message.attachments);
      return;
    }

    const session = this.getSession(sessionKey);
    if (session.queue.length >= this.config.maxQueuePerSender) {
      try {
        await this.markDeliveryStatus(dedup.key, 'failed', 'Queue full');
        if (this.running) {
          await this.sendReply(
            message,
            `Queue full (${this.config.maxQueuePerSender} pending). Wait or send /abort.`,
          );
        }
      } finally {
        await cleanupBridgeAttachments(message.attachments);
      }
      return;
    }

    session.queue.push({
      admissionSeq: ++this.nextAdmissionSeq,
      deliveryKey: dedup.key,
      chatId,
      sessionId: admission.sessionId,
      sessionFile: admission.sessionFile,
      message,
    });
    this.track(this.processNext(sessionKey));
  }

  private getSession(sessionKey: string): WorkerSessionState {
    let session = this.sessions.get(sessionKey);
    if (!session) {
      session = {
        queue: [],
        processing: false,
        abortController: undefined,
        runDone: undefined,
      };
      this.sessions.set(sessionKey, session);
    }
    return session;
  }

  private async handleBuiltInCommand(
    text: string,
    sessionKey: string,
    sessionFile: string,
    chatId: string,
    message: IncomingMessage,
    boundKey?: string,
    boundSessionFile?: string,
    boundRevision?: string,
    boundBridgeOwned?: boolean,
  ): Promise<string | null> {
    if (!this.config.commands || !text.startsWith('/')) return null;
    const [command] = text.slice(1).trim().split(/\s+/);
    if (!command) return null;

    if (command === 'status') {
      const stats = this.stats();
      return [
        'Persistent Feishu bridge status',
        `- Running: ${stats.running}`,
        `- Sessions: ${stats.sessions}`,
        `- Active prompts: ${stats.activePrompts}`,
        `- Queued: ${stats.queued}`,
        `- Duplicates skipped: ${stats.duplicatesSkipped}`,
      ].join('\n');
    }

    if (command === 'abort') {
      const session = this.sessions.get(sessionKey);
      if (!session?.abortController) return 'Nothing is running right now.';
      session.abortController.abort();
      return 'Aborting current prompt...';
    }

    if (command === 'new') {
      return this.resetSession(
        sessionKey,
        sessionFile,
        chatId,
        message,
        boundKey,
        boundSessionFile,
        boundRevision,
        boundBridgeOwned,
      );
    }

    if (command === 'help' || command === 'start') {
      return 'Send a message to talk with pi. Commands: /status, /abort, /new.';
    }

    return null;
  }

  private async drainSessionForReset(session: WorkerSessionState | undefined): Promise<void> {
    if (!session) return;
    for (const queued of session.queue.splice(0)) {
      await cleanupBridgeAttachments(queued.message.attachments);
      await this.markDeliveryStatus(queued.deliveryKey, 'failed', 'Dropped by /new').catch(
        () => undefined,
      );
    }
    await session.runDone;
  }

  private async resetSession(
    sessionKey: string,
    sessionFile: string,
    chatId: string,
    message: IncomingMessage,
    boundKey?: string,
    boundSessionFile?: string,
    boundRevision?: string,
    boundBridgeOwned?: boolean,
  ): Promise<string> {
    const isOperatorBound = Boolean(boundKey && boundSessionFile && !boundBridgeOwned);
    const session = this.sessions.get(sessionKey);
    const previous = this.resets.get(sessionKey);
    const dropped = session?.queue.length ?? 0;
    session?.abortController?.abort();

    let resetApplied = true;
    const reset = (async () => {
      await previous?.catch(() => undefined);
      await this.drainSessionForReset(session);
      if (isOperatorBound) {
        // Check revision and switch to a fresh bridge-owned session file atomically under the
        // state lock: never deletes the bound file, never cancels a parent chat conversation,
        // and never collides with another operator-bound session file.
        if (boundKey && boundSessionFile && boundRevision) {
          const baseSessionId =
            boundKey !== chatId ? boundKey : (channelSessionId(message) ?? chatId);
          const resetResult = await this.stateStore.resetBindingIfMatches({
            boundKey,
            expectedRevision: boundRevision,
            createFreshSession: (nonce) => {
              const sessionId = `${baseSessionId}-reset-${nonce}`;
              return {
                sessionId,
                sessionFile: channelSessionFilePath(this.cwd, message, sessionId),
              };
            },
          });
          resetApplied = resetResult.applied;
          if (resetResult.applied) {
            await this.movePendingQueueToFreshSession(
              sessionKey,
              boundKey,
              resetResult.sessionId,
              resetResult.sessionFile,
            );
          }
        } else {
          resetApplied = false;
        }
      } else {
        resetApplied = await this.stateStore.clearBridgeOwnedSessionIfMatches({
          ...(boundKey ? { boundKey } : {}),
          ...(boundRevision ? { expectedRevision: boundRevision } : {}),
          sessionFile,
        });
      }
    })();
    this.resets.set(sessionKey, reset);
    this.sessions.delete(sessionKey);
    try {
      await reset;
    } catch {
      this.emitLog('persistent-bridge-reset-failed', { sessionKey }, 'ERROR');
      return 'Session reset failed. Please try again.';
    } finally {
      if (this.resets.get(sessionKey) === reset) this.resets.delete(sessionKey);
    }
    if (!resetApplied) {
      return dropped > 0
        ? `Session reset (binding was updated concurrently; keeping replacement binding). Dropped ${dropped} queued message(s).`
        : 'Session reset (binding was updated concurrently; keeping replacement binding).';
    }
    if (isOperatorBound) {
      return dropped > 0
        ? `Session reset (switched to a new bridge session; preserved bound session file). Dropped ${dropped} queued message(s).`
        : 'Session reset (switched to a new bridge session; preserved bound session file).';
    }
    return dropped > 0 ? `Session reset. Dropped ${dropped} queued message(s).` : 'Session reset.';
  }

  private async processNext(sessionKey: string): Promise<void> {
    let pendingReset = this.resets.get(sessionKey);
    while (pendingReset) {
      await pendingReset.catch(() => undefined);
      pendingReset = this.resets.get(sessionKey);
    }
    const session = this.sessions.get(sessionKey);
    if (!session || session.processing || session.queue.length === 0) return;
    if (!this.running || this.activeCount >= this.config.maxConcurrent) return;

    const queued = session.queue.shift();
    if (!queued) return;

    session.processing = true;
    this.activeCount += 1;
    const ac = new AbortController();
    session.abortController = ac;

    let resolveRunDone!: () => void;
    session.runDone = new Promise<void>((done) => {
      resolveRunDone = done;
    });

    let rerouted = false;
    let rerouteSessionKey: string | undefined;
    const workerLockState: { write: Promise<string | null> | null } = { write: null };

    try {
      const freshRoute = await this.resolveCurrentRoute(queued.message, queued.chatId);
      if (!this.running || ac.signal.aborted) {
        await this.markDeliveryStatus(
          queued.deliveryKey,
          'interrupted',
          'Cancelled before turn started',
        ).catch(() => undefined);
        return;
      }
      if (freshRoute && resolve(freshRoute.sessionFile) !== sessionKey) {
        // Move `queued` and all other pending messages for the same sender/chat together in one
        // synchronous batch and merge into the destination queue by admission order.
        const batch: QueuedDelivery[] = [queued];
        const remaining: QueuedDelivery[] = [];
        for (const item of session.queue.splice(0)) {
          if (item.chatId === queued.chatId && item.message.sender === queued.message.sender) {
            batch.push(item);
          } else {
            remaining.push(item);
          }
        }
        session.queue.push(...remaining);

        for (const item of batch) {
          item.sessionId = freshRoute.sessionId;
          item.sessionFile = freshRoute.sessionFile;
        }

        rerouteSessionKey = resolve(freshRoute.sessionFile);
        this.mergeQueueByAdmissionOrder(this.getSession(rerouteSessionKey).queue, batch);
        rerouted = true;
        await this.updateDeliveryRoutes(batch, freshRoute.sessionId, freshRoute.sessionFile);
        return;
      }

      if (freshRoute && freshRoute.sessionId !== queued.sessionId) {
        queued.sessionId = freshRoute.sessionId;
        await this.updateDeliveryRoutes([queued], freshRoute.sessionId, queued.sessionFile);
      }

      await this.markDeliveryStatus(queued.deliveryKey, 'running').catch(() => undefined);
      if (!this.running || ac.signal.aborted) {
        await this.markDeliveryStatus(
          queued.deliveryKey,
          'interrupted',
          'Cancelled before turn started',
        ).catch(() => undefined);
        return;
      }

      this.adapter.sendTyping?.(queued.message.sender).catch(() => undefined);

      const bridgeModel = this.config.model ?? resolveDefaultBridgeModel();
      const bridgeProvider = this.config.provider ?? resolveDefaultBridgeProvider(bridgeModel);

      let result: BridgeRunResult;
      try {
        result = await this.worker.runTurn({
          cwd: this.cwd,
          sessionId: queued.sessionId,
          sessionFile: queued.sessionFile,
          prompt: queued.message.text,
          ...(queued.message.attachments ? { attachments: queued.message.attachments } : {}),
          timeoutMs: this.config.timeoutMs,
          model: bridgeModel,
          provider: bridgeProvider,
          piBin: this.config.piBin,
          env: this.config.env,
          extensions: this.config.extensions,
          signal: ac.signal,
          onSpawn: (pid) => {
            workerLockState.write = recordActiveWorker({
              stateDir: this.stateDir,
              adapterName: this.adapterName,
              pid,
              ...(process.platform !== 'win32' ? { pgid: pid } : {}),
              sessionFile: queued.sessionFile,
            }).catch(() => null);
          },
        });
      } catch (error) {
        result = {
          ok: false,
          response: '',
          error: safeErrorMessage(error),
        };
      }

      const reply = result.ok
        ? result.response
        : result.response || formatBridgeErrorReply(result.error);

      if (this.running && !ac.signal.aborted) {
        let replySent = false;
        try {
          await this.sendReply(queued.message, reply);
          replySent = true;
        } catch (error) {
          this.emitLog(
            'persistent-bridge-reply-failed',
            { key: queued.deliveryKey, adapter: this.adapterName },
            'ERROR',
          );
          await this.markDeliveryStatus(
            queued.deliveryKey,
            'failed',
            safeErrorMessage(error),
          ).catch(() => undefined);
        }
        if (replySent) {
          await this.markDeliveryStatus(
            queued.deliveryKey,
            result.ok ? 'replied' : 'failed',
            result.ok ? undefined : result.error,
          ).catch(() => {
            this.emitLog(
              'persistent-bridge-status-write-failed',
              { key: queued.deliveryKey, adapter: this.adapterName },
              'ERROR',
            );
          });
        }
      } else {
        await this.markDeliveryStatus(
          queued.deliveryKey,
          'interrupted',
          'Bridge stopped or turn aborted before reply',
        ).catch(() => undefined);
      }
    } finally {
      if (workerLockState.write) {
        const workerLockPath = await workerLockState.write.catch(() => null);
        if (workerLockPath) {
          await clearActiveWorker(workerLockPath).catch(() => undefined);
        }
      }
      if (!rerouted) {
        await cleanupBridgeAttachments(queued.message.attachments);
      }
      session.abortController = undefined;
      session.runDone = undefined;
      session.processing = false;
      this.activeCount = Math.max(0, this.activeCount - 1);
      if (session.queue.length === 0 && this.sessions.get(sessionKey) === session) {
        this.sessions.delete(sessionKey);
      }
      resolveRunDone();

      if (this.running) {
        if (rerouteSessionKey) this.track(this.processNext(rerouteSessionKey));
        if (session.queue.length > 0) this.track(this.processNext(sessionKey));
        this.drainWaiting();
      }
    }
  }

  private async movePendingQueueToFreshSession(
    oldSessionKey: string,
    boundKey: string,
    freshSessionId: string,
    freshSessionFile: string,
  ): Promise<void> {
    const oldSession = this.sessions.get(oldSessionKey);
    if (!oldSession || oldSession.queue.length === 0) return;

    const moved: QueuedDelivery[] = [];
    const remaining: QueuedDelivery[] = [];
    for (const item of oldSession.queue.splice(0)) {
      if (item.chatId === boundKey || item.message.sender === boundKey) {
        item.sessionId = freshSessionId;
        item.sessionFile = freshSessionFile;
        moved.push(item);
      } else {
        remaining.push(item);
      }
    }
    oldSession.queue.push(...remaining);
    if (oldSession.queue.length === 0 && !oldSession.processing) {
      this.sessions.delete(oldSessionKey);
    }
    if (moved.length === 0) return;

    if (!this.running) {
      for (const item of moved) {
        await this.markDeliveryStatus(
          item.deliveryKey,
          'interrupted',
          'Bridge stopped during reset reroute',
        ).catch(() => undefined);
        await cleanupBridgeAttachments(item.message.attachments);
      }
      return;
    }

    const freshSessionKey = resolve(freshSessionFile);
    // Merge the moved batch into `freshSessionKey` by admission order so older turns run ahead of
    // newer turns admitted directly to `freshSessionKey`, without jumping ahead of even older items.
    this.mergeQueueByAdmissionOrder(this.getSession(freshSessionKey).queue, moved);
    await this.updateDeliveryRoutes(moved, freshSessionId, freshSessionFile);
    if (this.running) {
      this.track(this.processNext(freshSessionKey));
    }
  }

  private async updateDeliveryRoutes(
    deliveries: QueuedDelivery[],
    sessionId: string,
    sessionFile: string,
  ): Promise<void> {
    if (deliveries.length === 0) return;
    await this.stateStore
      .update((state) => {
        const now = new Date().toISOString();
        for (const item of deliveries) {
          const record = state.deliveries[item.deliveryKey];
          if (record) {
            record.sessionId = sessionId;
            record.sessionFile = sessionFile;
            record.updatedAt = now;
          }
        }
      })
      .catch(() => undefined);
  }

  private async resolveCurrentRoute(
    message: IncomingMessage,
    chatId: string,
  ): Promise<{ sessionId: string; sessionFile: string } | null> {
    try {
      const state = await this.stateStore.read();
      const binding = state.bindings[message.sender] ?? state.bindings[chatId];
      const sessionId = binding?.sessionId ?? chatId;
      const sessionFile = resolve(
        binding?.sessionFile ?? channelSessionFilePath(this.cwd, message, chatId),
      );
      return { sessionId, sessionFile };
    } catch {
      return null;
    }
  }

  private mergeQueueByAdmissionOrder(queue: QueuedDelivery[], incoming: QueuedDelivery[]): void {
    if (incoming.length === 0) return;
    queue.push(...incoming);
    queue.sort((a, b) => a.admissionSeq - b.admissionSeq);
  }

  private drainWaiting(): void {
    if (!this.running || this.activeCount >= this.config.maxConcurrent) return;
    for (const [sessionKey, session] of this.sessions) {
      if (!session.processing && session.queue.length > 0) {
        this.track(this.processNext(sessionKey));
        if (this.activeCount >= this.config.maxConcurrent) return;
      }
    }
  }

  private async sendReply(message: IncomingMessage, text: string): Promise<void> {
    if (!this.adapter.send) {
      throw new Error(`Adapter "${this.adapterName}" does not support sending replies.`);
    }
    const timeoutSignal = AbortSignal.timeout(this.replyTimeoutMs);
    const signal = this.stopController
      ? AbortSignal.any([this.stopController.signal, timeoutSignal])
      : timeoutSignal;
    if (signal.aborted) {
      throw new Error('Reply cancelled before send');
    }
    let onAbort: (() => void) | undefined;
    try {
      const sendPromise = this.adapter.send(
        {
          adapter: this.adapterName,
          recipient: message.sender,
          text,
          ...(message.metadata ? { metadata: message.metadata } : {}),
        },
        signal,
      );
      // Race against signal abort because downstream HTTP SDKs (e.g. Feishu SDK) may not cancel in-flight calls.
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new Error('Reply timed out or cancelled'));
        signal.addEventListener('abort', onAbort, { once: true });
      });
      await Promise.race([sendPromise, abortPromise]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  private async markDeliveryStatus(
    key: string,
    status: 'running' | 'replied' | 'failed' | 'interrupted',
    error?: string,
  ): Promise<void> {
    await this.stateStore.update((state) => {
      const record = state.deliveries[key];
      if (!record) return;
      const now = new Date().toISOString();
      record.status = status;
      record.updatedAt = now;
      if (status === 'replied') {
        record.repliedAt = now;
        delete record.error;
      } else if (error) {
        record.error = error.slice(0, 500);
      }
    });
  }

  private track(promise: Promise<void>): void {
    this.inflightHandlers.add(promise);
    promise
      .catch(() => {
        this.emitLog('persistent-bridge-handler-error', { adapter: this.adapterName }, 'ERROR');
      })
      .finally(() => {
        this.inflightHandlers.delete(promise);
      });
  }

  private emitLog(
    event: string,
    data?: Record<string, unknown>,
    level: PersistentBridgeLogLevel = 'INFO',
  ): void {
    if (this.log) {
      this.log(event, data, level);
      return;
    }
    if (level === 'ERROR' || process.env.DEBUG?.includes('pi-channels')) {
      console.error('[pi-channels]', event, data ?? {});
    }
  }
}

export interface CreatePersistentFeishuBridgeFromConfigOptions {
  cwd: string;
  projectTrusted?: boolean;
  adapterName?: string;
  stateDir?: string;
  config?: ChannelConfig;
  worker?: SessionWorkerPort;
  log?: PersistentBridgeLogger;
}

export function createPersistentFeishuBridgeFromConfig(
  options: CreatePersistentFeishuBridgeFromConfigOptions,
): PersistentFeishuBridge {
  const cwd = resolve(options.cwd);
  const projectTrusted = options.projectTrusted ?? false;
  const config = options.config ?? loadChannelConfig(cwd, projectTrusted);
  const adapterName =
    options.adapterName?.trim() || config.bridge?.persistentAdapter?.trim() || 'feishu';
  const adapterConfig = config.adapters?.[adapterName];
  if (!adapterConfig) {
    throw new Error(`No adapter "${adapterName}" configured in pi-channels settings.`);
  }
  if (adapterConfig.type !== 'feishu') {
    throw new Error(
      `Persistent bridge prototype currently supports only Feishu adapters (got "${adapterConfig.type}").`,
    );
  }
  const feishuConfig = adapterConfig as FeishuAdapterConfig;
  if (feishuConfig.eventMode === 'off') {
    throw new Error(`Feishu adapter "${adapterName}" has eventMode="off" and cannot listen.`);
  }
  const adapter = createFeishuAdapter(feishuConfig, {
    log: (event, data, level) => {
      const normalized: PersistentBridgeLogLevel =
        level === 'ERROR' || level === 'WARN' ? level : 'INFO';
      if (options.log) {
        options.log(event, data, normalized);
        return;
      }
      if (normalized === 'ERROR' || process.env.DEBUG?.includes('pi-channels')) {
        console.error('[pi-channels]', event, sanitizeAdapterLogData(adapterName, data));
      }
    },
  });
  const stateDir = defaultPersistentStateDir(cwd, options.stateDir ?? config.bridge?.stateDir, {
    projectTrusted,
  });
  return new PersistentFeishuBridge({
    cwd,
    adapterName,
    adapter,
    stateDir,
    ...(config.bridge ? { bridgeConfig: config.bridge } : {}),
    ...(options.worker ? { worker: options.worker } : {}),
    ...(options.log ? { log: options.log } : {}),
  });
}

function sanitizeAdapterLogData(
  adapterName: string,
  data?: Record<string, unknown>,
): Record<string, unknown> {
  const safe: Record<string, unknown> = { adapter: adapterName };
  if (!data) return safe;
  for (const key of ['code', 'messageId', 'eventId', 'chatId', 'messageType', 'status'] as const) {
    if (data[key] !== undefined) safe[key] = data[key];
  }
  return safe;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.slice(0, 500);
}
