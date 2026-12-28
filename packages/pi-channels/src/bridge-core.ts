import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { ChannelRegistry } from './registry.js';
import type { BridgeConfig, IncomingAttachment, IncomingMessage } from './types.js';

export type PromptOptions = {
  cwd: string;
  prompt: string;
  attachments?: IncomingAttachment[];
  sessionFile?: string;
  senderKey: string;
  timeoutMs: number;
  model: string | null;
  provider: string | null;
  piBin: string;
  env?: Record<string, string>;
  extensions?: string[];
  signal?: AbortSignal;
};
export type ChannelPrompt = (options: PromptOptions) => Promise<BridgeRunResult>;
type BridgeRunResult = {
  ok: boolean;
  response: string;
  error?: string;
  commit?: () => void;
};

type QueuedMessage = {
  current: () => boolean;
  message: IncomingMessage;
};

type SessionState = {
  queue: QueuedMessage[];
  processing: boolean;
  abortController: AbortController | undefined;
  runDone: Promise<void> | undefined;
};

// The reply waits on turn persistence, so a hung internal API must not hold the channel queue.
const CHANNEL_SESSION_PERSIST_TIMEOUT_MS = 10_000;

const DEFAULTS: Required<BridgeConfig> = {
  enabled: false,
  timeoutMs: 300_000,
  maxQueuePerSender: 5,
  maxConcurrent: 2,
  model: null as string | null,
  provider: null as string | null,
  piBin: '',
  commands: true,
  persistSessions: true,
  apiBase: '',
  env: {},
  extensions: [],
};

// A reload replaces the bridge but reuses its registry and sender session files.
const barriers = new WeakMap<ChannelRegistry, Map<string, Promise<void>>>();

export class ChannelBridge {
  private config: Required<BridgeConfig>;
  private cwd: string;
  private registry: ChannelRegistry;
  private running = false;
  private activeCount = 0;
  private sessions = new Map<string, SessionState>();
  private resets: Map<string, Promise<void>>;

  constructor(
    config: BridgeConfig | undefined,
    cwd: string,
    registry: ChannelRegistry,
    private readonly runPrompt: ChannelPrompt,
    private readonly reset?: (key: string) => void,
  ) {
    this.config = { ...DEFAULTS, ...(config ?? {}) };
    this.cwd = cwd;
    this.registry = registry;
    this.resets = barriers.get(registry) ?? new Map();
    barriers.set(registry, this.resets);
  }

  start(): void {
    this.running = true;
  }

  stop(): void {
    this.running = false;
    for (const [key, session] of this.sessions) {
      session.abortController?.abort();
      const done = session.runDone;
      if (done) {
        this.resets.set(key, done);
        void done.then(() => {
          if (this.resets.get(key) === done) this.resets.delete(key);
        });
      }
      for (const queued of session.queue) void cleanupBridgeAttachments(queued.message.attachments);
    }
    this.sessions = new Map();
    this.activeCount = 0;
  }

  isActive(): boolean {
    return this.running;
  }

  protected get sessionApiBase(): string {
    const explicit =
      trimToNull(this.config.apiBase) ??
      trimToNull(process.env.PI_AGENT_API_BASE) ??
      trimToNull(process.env.DESKTOP_API_BASE);
    return explicit?.replace(/\/+$/, '') ?? '';
  }

  stats(): { active: boolean; sessions: number; activePrompts: number; queued: number } {
    let queued = 0;
    for (const session of this.sessions.values()) queued += session.queue.length;
    return {
      active: this.running,
      sessions: this.sessions.size,
      activePrompts: this.activeCount,
      queued,
    };
  }

  async handleMessage(message: IncomingMessage): Promise<void> {
    if (!this.running) {
      await cleanupBridgeAttachments(message.attachments);
      return;
    }
    const text = message.text.trim();
    if (!text && !message.attachments?.some((attachment) => attachment.type === 'image')) {
      await cleanupBridgeAttachments(message.attachments);
      return;
    }

    const senderKey = channelSessionKey(message);
    // A channel name can be reused while a command or model request is in flight.
    const sessions = this.sessions;
    const registration = this.registry.getRegistration(message.adapter);
    const current = () =>
      this.sessions === sessions && this.registry.getRegistration(message.adapter) === registration;
    const builtInReply = await this.handleBuiltInCommand(message, text);
    if (!current()) {
      await cleanupBridgeAttachments(message.attachments);
      return;
    }
    if (builtInReply !== null) return this.replyWithoutPrompt(message, builtInReply);

    const session = this.getSession(senderKey);
    if (session.queue.length >= this.config.maxQueuePerSender) {
      return this.replyWithoutPrompt(
        message,
        `Queue full (${this.config.maxQueuePerSender} pending). Wait or send /abort.`,
      );
    }

    session.queue.push({ current, message });
    void this.processNext(senderKey);
  }

  private async replyWithoutPrompt(message: IncomingMessage, text: string): Promise<void> {
    try {
      await this.registry.sendReply({
        adapter: message.adapter,
        recipient: message.sender,
        text,
        ...(message.metadata ? { metadata: message.metadata } : {}),
      });
    } finally {
      await cleanupBridgeAttachments(message.attachments);
    }
  }

  private async sendProcessingAck(message: IncomingMessage, signal: AbortSignal): Promise<void> {
    const metadata =
      message.adapter === 'wecom'
        ? {
            ...message.metadata,
            wecomReplyFinish: false,
          }
        : message.metadata;
    await this.registry
      .sendReply(
        {
          adapter: message.adapter,
          recipient: message.sender,
          text: '收到，正在处理...',
          ...(metadata ? { metadata } : {}),
        },
        signal,
      )
      .catch(() => undefined);
  }

  private getSession(senderKey: string): SessionState {
    let session = this.sessions.get(senderKey);
    if (!session) {
      session = {
        queue: [],
        processing: false,
        abortController: undefined,
        runDone: undefined,
      };
      this.sessions.set(senderKey, session);
    }
    return session;
  }

  private async handleBuiltInCommand(
    message: IncomingMessage,
    text: string,
  ): Promise<string | null> {
    if (!this.config.commands || !text.startsWith('/')) return null;
    const [command] = text.slice(1).trim().split(/\s+/);
    if (!command) return null;
    const senderKey = channelSessionKey(message);

    if (command === 'status') {
      const stats = this.stats();
      return [
        'Channel bridge status',
        `- Active: ${stats.active}`,
        `- Sessions: ${stats.sessions}`,
        `- Active prompts: ${stats.activePrompts}`,
        `- Queued: ${stats.queued}`,
      ].join('\n');
    }

    if (command === 'abort') {
      const session = this.sessions.get(senderKey);
      if (!session?.abortController) return 'Nothing is running right now.';
      session.abortController.abort();
      return 'Aborting current prompt...';
    }

    if (command === 'new') {
      return this.resetSession(message);
    }

    if (command === 'help' || command === 'start') {
      return 'Send a message to talk with pi. Commands: /status, /abort, /new.';
    }

    return null;
  }

  /**
   * Reset one channel conversation. Aborting is asynchronous, and Pi rewrites
   * the whole session file when it saves, so the file is only unlinked after
   * the in-flight child has exited — otherwise that child can recreate the
   * history `/new` is meant to clear.
   */
  private async resetSession(message: IncomingMessage): Promise<string> {
    const senderKey = channelSessionKey(message);
    const session = this.sessions.get(senderKey);
    const previous = this.resets.get(senderKey);
    const dropped = session?.queue.length ?? 0;
    session?.abortController?.abort();
    const reset = (async () => {
      await previous?.catch(() => undefined);
      if (session) {
        for (const queued of session.queue) {
          await cleanupBridgeAttachments(queued.message.attachments);
        }
        session.queue.length = 0;
        await session.runDone;
      }
      const sessionId = channelSessionId(message);
      if (this.reset) {
        this.reset(senderKey);
        return;
      }
      if (!sessionId) return;
      await rm(channelSessionFilePath(this.cwd, message, sessionId), { force: true });
    })();
    this.resets.set(senderKey, reset);
    this.sessions.delete(senderKey);
    try {
      await reset;
    } catch {
      console.error('[pi-channels] failed to reset channel session');
      return 'Session reset failed. Please try again.';
    } finally {
      if (this.resets.get(senderKey) === reset) this.resets.delete(senderKey);
    }
    return dropped > 0 ? `Session reset. Dropped ${dropped} queued message(s).` : 'Session reset.';
  }

  private async processNext(senderKey: string): Promise<void> {
    let pendingReset = this.resets.get(senderKey);
    while (pendingReset) {
      await pendingReset.catch(() => undefined);
      pendingReset = this.resets.get(senderKey);
    }
    const session = this.sessions.get(senderKey);
    if (!session || session.processing || session.queue.length === 0) return;
    if (this.activeCount >= this.config.maxConcurrent) return;

    const queued = session.queue.shift();
    if (!queued) return;

    const sessions = this.sessions;
    session.processing = true;
    this.activeCount++;
    let released = false;
    const releaseSlot = () => {
      if (sessions !== this.sessions) return;
      released = true;
      this.activeCount--;
      this.drainWaiting();
    };
    try {
      if (!queued.current()) {
        console.error('[pi-channels] Dropped a queued message after its connection was replaced.');
        return await cleanupBridgeAttachments(queued.message.attachments);
      }
      const { message } = queued;
      if (shouldSendProcessingAck(message)) {
        const ack = new AbortController();
        session.abortController = ack;
        await this.sendProcessingAck(message, ack.signal);
        if (!queued.current() || this.sessions.get(senderKey) !== session)
          return await cleanupBridgeAttachments(message.attachments);
        if (ack.signal.aborted) return await this.replyWithoutPrompt(message, '(aborted)');
      }
      // Wait until this turn can no longer write to the conversation.
      const reply = this.reply(senderKey, session, queued, releaseSlot);
      session.runDone = reply.catch(() => undefined);
      await reply;
    } catch {
      console.error('[pi-channels] channel reply failed');
    } finally {
      session.abortController = undefined;
      session.processing = false;
      if (!released) releaseSlot();
      else if (sessions === this.sessions && session.queue.length > 0)
        void this.processNext(senderKey);
    }
  }

  private async reply(
    senderKey: string,
    session: SessionState,
    queued: QueuedMessage,
    releaseSlot: () => void,
  ): Promise<void> {
    const ac = new AbortController();
    session.abortController = ac;
    // Queued work can be discarded by replacement, reset or shutdown before it starts.
    const started = persistChannelTurnStarted({
      apiBase: this.sessionApiBase,
      enabled: this.config.persistSessions,
      cwd: this.cwd,
      message: queued.message,
    });
    const adapter = this.registry.getRegistration(queued.message.adapter)?.adapter;
    adapter?.sendTyping?.(queued.message.sender).catch(() => undefined);

    const bridgeModel = this.config.model ?? (this.reset ? null : resolveDefaultBridgeModel());
    const bridgeProvider = this.config.provider ?? resolveDefaultBridgeProvider(bridgeModel);
    const sessionId = channelSessionId(queued.message);
    let result: BridgeRunResult;
    try {
      result = await this.runPrompt({
        cwd: this.cwd,
        prompt: queued.message.text,
        ...(queued.message.attachments ? { attachments: queued.message.attachments } : {}),
        senderKey,
        ...(!this.reset && sessionId
          ? { sessionFile: channelPromptSessionFile(this.cwd, queued.message, sessionId) }
          : {}),
        timeoutMs: this.config.timeoutMs,
        model: bridgeModel,
        provider: bridgeProvider,
        piBin: this.config.piBin,
        signal: ac.signal,
        env: this.config.env,
        extensions: this.config.extensions,
      });
    } finally {
      await cleanupBridgeAttachments(queued.message.attachments);
    }

    // The CLI child has finished writing its session. Only a deferred history
    // commit (Roam) needs to keep reset or reload waiting for delivery.
    if (!result.commit) session.runDone = undefined;
    const reply = result.ok
      ? result.response
      : result.response || formatBridgeErrorReply(result.error);
    // The session API records model completion independently of transport delivery.
    await started;
    await persistChannelTurn({
      apiBase: this.sessionApiBase,
      enabled: this.config.persistSessions,
      cwd: this.cwd,
      message: queued.message,
      reply,
      model: bridgeModel,
      provider: bridgeProvider,
    });
    if (!queued.current() || this.sessions.get(senderKey) !== session) return;
    // /abort stops the prompt, but its acknowledgement still needs a live signal.
    if (ac.signal.aborted) session.abortController = new AbortController();
    // A slow reply keeps its place in this chat without blocking other chats.
    const timer = setTimeout(releaseSlot, 30_000);
    try {
      const delivered = await this.registry.sendReply(
        {
          adapter: queued.message.adapter,
          recipient: queued.message.sender,
          text: reply,
          ...(queued.message.metadata ? { metadata: queued.message.metadata } : {}),
        },
        session.abortController.signal,
      );
      if (delivered.ok) result.commit?.();
    } finally {
      clearTimeout(timer);
    }
  }

  private drainWaiting(): void {
    if (this.activeCount >= this.config.maxConcurrent) return;
    for (const [senderKey, session] of this.sessions) {
      if (!session.processing && session.queue.length > 0) {
        void this.processNext(senderKey);
        if (this.activeCount >= this.config.maxConcurrent) return;
      }
    }
  }
}

function shouldSendProcessingAck(message: IncomingMessage): boolean {
  if (message.adapter === 'wecom') return Boolean(message.metadata?.wecomReplyFrame);
  if (message.adapter === 'dingtalk') return typeof message.metadata?.sessionWebhook === 'string';
  return false;
}

async function persistChannelTurn(input: {
  apiBase: string;
  enabled: boolean;
  cwd: string;
  message: IncomingMessage;
  reply: string;
  model: string | null;
  provider: string | null;
}): Promise<void> {
  if (!input.enabled) return;
  const { apiBase } = input;
  if (!apiBase) return;
  const sessionId = channelSessionId(input.message);
  if (!sessionId) return;
  const title = channelSessionTitle(input.message, sessionId);
  const body = {
    phase: 'completed',
    sessionId,
    conversationId: sessionId,
    title,
    adapter: input.message.adapter,
    recipient: sessionId,
    userMessage: input.message.text,
    assistantMessage: input.reply,
    createdAt: channelMessageCreatedAt(input.message),
    workspaceDir: process.env.PI_AGENT_WORKSPACE || input.cwd,
    model: modelPayload(input.provider, input.model),
  };
  try {
    const response = await fetch(`${apiBase}/internal/channel-sessions/turn`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pi-agent-internal': 'channel-bridge',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CHANNEL_SESSION_PERSIST_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.warn('[pi-channels] channel_session_persist_failed', {
        status: response.status,
        sessionId,
      });
    }
  } catch (error) {
    console.warn('[pi-channels] channel_session_persist_failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function persistChannelTurnStarted(input: {
  apiBase: string;
  enabled: boolean;
  cwd: string;
  message: IncomingMessage;
}): Promise<void> {
  if (!input.enabled) return;
  const { apiBase } = input;
  if (!apiBase) return;
  const sessionId = channelSessionId(input.message);
  if (!sessionId) return;
  const title = channelSessionTitle(input.message, sessionId);
  const body = {
    phase: 'started',
    sessionId,
    conversationId: sessionId,
    title,
    adapter: input.message.adapter,
    recipient: sessionId,
    userMessage: input.message.text,
    createdAt: channelMessageCreatedAt(input.message),
    workspaceDir: process.env.PI_AGENT_WORKSPACE || input.cwd,
  };
  try {
    const response = await fetch(`${apiBase}/internal/channel-sessions/turn`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pi-agent-internal': 'channel-bridge',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CHANNEL_SESSION_PERSIST_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.warn('[pi-channels] channel_session_start_failed', {
        status: response.status,
        sessionId,
      });
    }
  } catch (error) {
    console.warn('[pi-channels] channel_session_start_failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function channelSessionKey(message: IncomingMessage): string {
  return `${message.adapter}:${channelSessionId(message) ?? message.sender}`;
}

function channelSessionId(message: IncomingMessage): string | undefined {
  const metadata = message.metadata ?? {};
  if (message.adapter === 'feishu') {
    return (
      trimToNull(typeof metadata.chatId === 'string' ? metadata.chatId : undefined) ??
      trimToNull(message.sender.split(':')[0]) ??
      undefined
    );
  }
  return trimToNull(message.sender.split(':')[0]) ?? undefined;
}

function channelSessionTitle(message: IncomingMessage, sessionId: string): string {
  const metadata = message.metadata ?? {};
  const name =
    trimToNull(
      typeof metadata.chatName === 'string'
        ? metadata.chatName
        : typeof metadata.groupName === 'string'
          ? metadata.groupName
          : undefined,
    ) ?? sessionId;
  return `${adapterDisplayName(message.adapter)} / ${name}`;
}

function channelMessageCreatedAt(message: IncomingMessage): string {
  const createTime = message.metadata?.createTime;
  if (typeof createTime === 'number' && Number.isFinite(createTime)) {
    return new Date(createTime > 10_000_000_000 ? createTime : createTime * 1000).toISOString();
  }
  if (typeof createTime === 'string' && createTime.trim()) {
    const numeric = Number(createTime);
    if (Number.isFinite(numeric)) {
      return new Date(numeric > 10_000_000_000 ? numeric : numeric * 1000).toISOString();
    }
    if (!Number.isNaN(Date.parse(createTime))) {
      return new Date(createTime).toISOString();
    }
  }
  return new Date().toISOString();
}

function adapterDisplayName(adapter: string): string {
  if (adapter === 'feishu') return '飞书';
  if (adapter === 'wecom') return '企微';
  return adapter;
}

function modelPayload(
  provider: string | null,
  model: string | null,
): { provider?: string; model?: string } | undefined {
  const cleanProvider = trimToNull(provider ?? undefined);
  const cleanModel = trimToNull(model ?? undefined);
  if (!cleanProvider && !cleanModel) return undefined;
  return {
    ...(cleanProvider ? { provider: cleanProvider } : {}),
    ...(cleanModel ? { model: cleanModel } : {}),
  };
}

function channelPromptSessionFile(
  cwd: string,
  message: IncomingMessage,
  sessionId: string,
): string {
  const sessionFile = channelSessionFilePath(cwd, message, sessionId);
  if (existsSync(cwd)) mkdirSync(dirname(sessionFile), { recursive: true });
  return sessionFile;
}

/** Deterministic per-conversation session path; `/new` deletes exactly this file. */
function channelSessionFilePath(cwd: string, message: IncomingMessage, sessionId: string): string {
  const fingerprint = createHash('sha256')
    .update(`${message.adapter}:${sessionId}`)
    .digest('hex')
    .slice(0, 24);
  return join(cwd, '.pi', 'channel-sessions', `${message.adapter}-${fingerprint}.jsonl`);
}

function formatBridgeErrorReply(error: string | undefined): string {
  const message = error?.trim();
  if (!message) return 'Error: unknown';
  if (
    /\b401\b/.test(message) ||
    /invalid x-api-key/i.test(message) ||
    /authentication_error/i.test(message)
  ) {
    return '模型服务认证失败，请检查 API Key 后点击“更新配置”或重启服务。';
  }
  return `Error: ${message}`;
}

export function formatBridgePrompt(prompt: string): string {
  return `来自即时通讯的用户消息：\n${prompt}`;
}

export async function cleanupBridgeAttachments(
  attachments: IncomingAttachment[] | undefined,
): Promise<void> {
  if (!attachments?.length) return;
  const tempRoot = resolve(tmpdir());
  await Promise.all(
    attachments.map(async ({ type, path }) => {
      if (type !== 'image' || basename(path) !== 'image') return;
      const dir = dirname(resolve(path));
      if (dirname(dir) !== tempRoot || !basename(dir).startsWith('pi-channels-feishu-image-'))
        return;
      await rm(dir, { recursive: true, force: true }).catch(() => {
        console.error('[pi-channels] Failed to remove a temporary Feishu image.');
      });
    }),
  );
}

export function resolveDefaultBridgeModel(): string | null {
  return trimToNull(process.env.ANTHROPIC_MODEL) ?? trimToNull(process.env.MODEL) ?? null;
}

export function resolveDefaultBridgeProvider(model: string | null): string | null {
  if (!model || model.includes('/')) return null;
  if (process.env.ANTHROPIC_BASE_URL && process.env.ANTHROPIC_API_KEY) {
    return 'anthropic-compatible';
  }
  return null;
}

export function trimToNull(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}
