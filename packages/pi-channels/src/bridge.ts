import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfigDir } from '@amaster.ai/pi-shared/settings';
import {
  DefaultPackageManager,
  getPackageDir,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { ChannelRegistry } from './registry.js';
import type { BridgeConfig, IncomingAttachment, IncomingMessage } from './types.js';

export type BridgeRunResult = {
  ok: boolean;
  response: string;
  error?: string;
};

type QueuedMessage = {
  id: string;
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

const DEFAULTS: Required<Omit<BridgeConfig, 'mode' | 'stateDir' | 'persistentAdapter'>> &
  Pick<BridgeConfig, 'mode' | 'stateDir' | 'persistentAdapter'> = {
  enabled: false,
  mode: 'cli',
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

let idCounter = 0;

export class ChatBridge {
  private config: typeof DEFAULTS;
  private cwd: string;
  private registry: ChannelRegistry;
  private running = false;
  private activeCount = 0;
  private sessions = new Map<string, SessionState>();
  private resets = new Map<string, Promise<void>>();

  constructor(config: BridgeConfig | undefined, cwd: string, registry: ChannelRegistry) {
    this.config = { ...DEFAULTS, ...(config ?? {}) };
    this.cwd = cwd;
    this.registry = registry;
  }

  start(): void {
    this.running = true;
  }

  stop(): void {
    this.running = false;
    for (const session of this.sessions.values()) {
      session.abortController?.abort();
      for (const queued of session.queue) void cleanupBridgeAttachments(queued.message.attachments);
    }
    this.sessions.clear();
    this.activeCount = 0;
  }

  isActive(): boolean {
    return this.running;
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
    const builtInReply = await this.handleBuiltInCommand(message, text);
    if (builtInReply !== null) {
      try {
        await this.registry.send({
          adapter: message.adapter,
          recipient: message.sender,
          text: builtInReply,
          ...(message.metadata ? { metadata: message.metadata } : {}),
        });
      } finally {
        await cleanupBridgeAttachments(message.attachments);
      }
      return;
    }

    const session = this.getSession(senderKey);
    if (session.queue.length >= this.config.maxQueuePerSender) {
      try {
        await this.registry.send({
          adapter: message.adapter,
          recipient: message.sender,
          text: `Queue full (${this.config.maxQueuePerSender} pending). Wait or send /abort.`,
          ...(message.metadata ? { metadata: message.metadata } : {}),
        });
      } finally {
        await cleanupBridgeAttachments(message.attachments);
      }
      return;
    }

    session.queue.push({ id: `msg-${Date.now()}-${++idCounter}`, message });
    void persistChannelTurnStarted({
      apiBase: this.config.apiBase,
      enabled: this.config.persistSessions,
      cwd: this.cwd,
      message,
    });
    await this.sendProcessingAck(message);
    void this.processNext(senderKey);
  }

  private async sendProcessingAck(message: IncomingMessage): Promise<void> {
    if (!shouldSendProcessingAck(message)) return;
    const metadata =
      message.adapter === 'wecom'
        ? {
            ...message.metadata,
            wecomReplyFinish: false,
          }
        : message.metadata;
    await this.registry
      .send({
        adapter: message.adapter,
        recipient: message.sender,
        text: '收到，正在处理...',
        ...(metadata ? { metadata } : {}),
      })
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

    session.processing = true;
    this.activeCount++;
    const ac = new AbortController();
    session.abortController = ac;
    const adapter = this.registry.getAdapter(queued.message.adapter);
    adapter?.sendTyping?.(queued.message.sender).catch(() => undefined);

    const bridgeModel = this.config.model ?? resolveDefaultBridgeModel();
    const bridgeProvider = this.config.provider ?? resolveDefaultBridgeProvider(bridgeModel);
    const sessionId = channelSessionId(queued.message);
    let result: BridgeRunResult;
    try {
      const run = runBridgePrompt({
        cwd: this.cwd,
        prompt: queued.message.text,
        ...(queued.message.attachments ? { attachments: queued.message.attachments } : {}),
        ...(sessionId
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
      session.runDone = run.then(
        () => undefined,
        () => undefined,
      );
      result = await run;
    } finally {
      await cleanupBridgeAttachments(queued.message.attachments);
    }

    const reply = result.ok
      ? result.response
      : result.response || formatBridgeErrorReply(result.error);
    await persistChannelTurn({
      apiBase: this.config.apiBase,
      enabled: this.config.persistSessions,
      cwd: this.cwd,
      message: queued.message,
      reply,
      model: bridgeModel,
      provider: bridgeProvider,
    });
    await this.registry.send({
      adapter: queued.message.adapter,
      recipient: queued.message.sender,
      text: reply,
      ...(queued.message.metadata ? { metadata: queued.message.metadata } : {}),
    });

    session.abortController = undefined;
    session.processing = false;
    this.activeCount--;
    if (session.queue.length > 0) void this.processNext(senderKey);
    this.drainWaiting();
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
  const apiBase = resolvePiAgentApiBase(input.apiBase);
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
  const apiBase = resolvePiAgentApiBase(input.apiBase);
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

export function channelSessionId(message: IncomingMessage): string | undefined {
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

function resolvePiAgentApiBase(configured: string): string | undefined {
  const explicit =
    trimToNull(configured) ??
    trimToNull(process.env.PI_AGENT_API_BASE) ??
    trimToNull(process.env.DESKTOP_API_BASE);
  if (explicit) return explicit.replace(/\/+$/, '');
  const port = trimToNull(process.env.DESKTOP_PORT) ?? trimToNull(process.env.PORT);
  return port ? `http://127.0.0.1:${port}` : undefined;
}

export function runBridgePrompt(options: {
  cwd: string;
  prompt: string;
  attachments?: IncomingAttachment[];
  sessionFile?: string;
  timeoutMs: number;
  model: string | null;
  provider: string | null;
  piBin: string;
  env?: Record<string, string>;
  extensions?: string[];
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
}): Promise<BridgeRunResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ ok: false, response: '(aborted)', error: 'Aborted' });
      return;
    }
    if (
      options.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0)
    ) {
      resolve({
        ok: false,
        response: '',
        error: `Invalid timeoutMs (${String(options.timeoutMs)}): expected a non-negative finite number`,
      });
      return;
    }
    const args = ['-p', '--offline', '--no-extensions'];
    if (options.sessionFile) {
      args.push('--session', options.sessionFile);
    } else {
      args.push('--no-session');
    }
    const model = options.model ?? resolveDefaultBridgeModel();
    const provider = options.provider ?? resolveDefaultBridgeProvider(model);
    if (shouldAttachBridgeProvider(provider)) {
      args.push('-e', resolveBridgeProviderExtensionPath());
    }
    // The child always runs with `--no-extensions`; the allowlist only adds back
    // the extension sources an operator named explicitly.
    for (const source of normalizeExtensionSources(options.extensions)) {
      args.push('-e', resolveInstalledExtensionSource(source));
    }
    if (provider) args.push('--provider', provider);
    if (model) args.push('--model', model);
    for (const attachment of options.attachments ?? []) {
      if (attachment.type === 'image') args.push(`@${attachment.path}`);
    }
    args.push(formatBridgePrompt(options.prompt));
    let command: string;
    let commandArgs: string[];
    try {
      const resolvedCommand = resolvePiCommand(options.piBin, options.cwd);
      command = resolvedCommand.command;
      commandArgs = [...resolvedCommand.argsPrefix, ...args];
    } catch (error) {
      resolve({
        ok: false,
        response: '',
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    if (process.env.DEBUG?.includes('pi-channels')) {
      console.error('[pi-channels] bridge_run_prompt', {
        cwd: options.cwd,
        command,
        provider,
        model,
        sessionFile: options.sessionFile,
        extensions: normalizeExtensionSources(options.extensions),
        hasAnthropicBaseUrl: Boolean(process.env.ANTHROPIC_BASE_URL),
        hasAnthropicApiKey: Boolean(process.env.ANTHROPIC_API_KEY),
        providerExtension: shouldAttachBridgeProvider(provider)
          ? resolveBridgeProviderExtensionPath()
          : undefined,
      });
    }

    let child: ChildProcess;
    const useProcessGroup = process.platform !== 'win32';
    try {
      child = spawn(command, commandArgs, {
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...(options.env ?? {}) },
        detached: useProcessGroup,
      });
    } catch (error) {
      resolve({
        ok: false,
        response: '',
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    if (typeof child.pid === 'number' && child.pid > 0) {
      try {
        options.onSpawn?.(child.pid);
      } catch {
        // Ignore observer errors so worker lifecycle handling always proceeds.
      }
    }

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const isProcessGroupAlive = (pid: number): boolean => {
      try {
        process.kill(-pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === 'EPERM';
      }
    };

    const killChild = (signal: NodeJS.Signals) => {
      if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Fall back to direct child signal if process group already exited or is unavailable.
        }
      }
      child.kill(signal);
    };

    let timedOut = false;
    let terminated = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimers = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };
    const terminate = () => {
      terminated = true;
      killChild('SIGTERM');
      if (killTimer === undefined) {
        killTimer = setTimeout(() => {
          const groupAlive =
            useProcessGroup && typeof child.pid === 'number' && child.pid > 0
              ? isProcessGroupAlive(child.pid)
              : child.exitCode === null && child.signalCode === null;
          if (groupAlive) {
            killChild('SIGKILL');
          }
        }, 2_000);
        killTimer.unref();
      }
    };
    if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, options.timeoutMs);
      timeoutTimer.unref();
    }
    const abort = () => terminate();
    options.signal?.addEventListener('abort', abort, { once: true });

    child.on('close', (code) => {
      clearTimers();
      options.signal?.removeEventListener('abort', abort);
      // If a terminated launcher exited and closed stdio while a descendant in its POSIX
      // process group is still alive, force-kill the remaining group members before resolving.
      if (
        terminated &&
        useProcessGroup &&
        typeof child.pid === 'number' &&
        child.pid > 0 &&
        isProcessGroupAlive(child.pid)
      ) {
        killChild('SIGKILL');
      }
      const response = stdout.trim();
      if (options.signal?.aborted) {
        resolve({ ok: false, response: response || '(aborted)', error: 'Aborted' });
      } else if (timedOut) {
        resolve({
          ok: false,
          response,
          error: stderr.trim() || `Timed out after ${options.timeoutMs}ms`,
        });
      } else if (code === 0) {
        resolve({ ok: true, response: response || '(no output)' });
      } else {
        resolve({ ok: false, response, error: stderr.trim() || `Exit code ${code ?? 1}` });
      }
    });

    child.on('error', (error) => {
      clearTimers();
      options.signal?.removeEventListener('abort', abort);
      resolve({ ok: false, response: '', error: error.message });
    });
  });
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
export function channelSessionFilePath(
  cwd: string,
  message: IncomingMessage,
  sessionId: string,
): string {
  const fingerprint = createHash('sha256')
    .update(`${message.adapter}:${sessionId}`)
    .digest('hex')
    .slice(0, 24);
  return join(cwd, '.pi', 'channel-sessions', `${message.adapter}-${fingerprint}.jsonl`);
}

export function formatBridgeErrorReply(error: string | undefined): string {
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

function formatBridgePrompt(prompt: string): string {
  return `来自即时通讯的用户消息：\n${prompt}`;
}

export async function cleanupBridgeAttachments(
  attachments: IncomingAttachment[] | undefined,
): Promise<void> {
  const tempRoot = resolve(tmpdir());
  const tempPrefix = join(tempRoot, 'pi-channels-feishu-image-');
  await Promise.all(
    (attachments ?? [])
      .filter((attachment) => resolve(attachment.path).startsWith(tempPrefix))
      .map((attachment) =>
        rm(dirname(attachment.path), { recursive: true, force: true }).catch(() => undefined),
      ),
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

function shouldAttachBridgeProvider(provider: string | null): boolean {
  return provider === 'anthropic-compatible';
}

function resolveBridgeProviderExtensionPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'bridge-provider.js');
}

export function resolvePiCommand(
  configured: string,
  cwd: string,
  packageDir = getPackageDir(),
): { command: string; argsPrefix: string[] } {
  const explicit = trimToNull(configured) ?? trimToNull(process.env.PI_CHANNELS_PI_BIN);
  if (explicit) {
    if (isAbsolute(explicit)) {
      const command = realpathSync.native(explicit);
      if (isInsideWorkspace(command, cwd)) {
        throw new Error('Channel bridge Pi binary must be outside the workspace.');
      }
      return { command, argsPrefix: [] };
    }
    if (explicit.includes('/') || explicit.includes('\\')) {
      throw new Error(
        'Channel bridge Pi binary must be an absolute path or executable name on PATH.',
      );
    }
    const command = resolvePiBinaryOnPath(explicit, cwd);
    if (command) return { command, argsPrefix: [] };
    throw new Error(`Channel bridge Pi binary "${explicit}" was not found on PATH.`);
  }

  const cliPath = join(packageDir, 'dist', 'cli.js');
  if (existsSync(cliPath)) {
    return {
      command: realpathSync.native(process.execPath),
      argsPrefix: [realpathSync.native(cliPath)],
    };
  }

  const command = resolvePiBinaryOnPath('pi', cwd);
  if (command) return { command, argsPrefix: [] };
  throw new Error(
    `Channel bridge could not find Pi CLI at "${cliPath}" or on PATH; set ` +
      'pi-channels.bridge.piBin or PI_CHANNELS_PI_BIN to an absolute path or executable name on PATH.',
  );
}

function resolvePiBinaryOnPath(name: string, cwd: string): string | null {
  const executableNames =
    process.platform === 'win32' && !name.toLowerCase().endsWith('.exe')
      ? [`${name}.exe`, name]
      : [name];
  for (const rawEntry of (process.env.PATH ?? '').split(delimiter)) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, '$1');
    if (!entry || !isAbsolute(entry)) continue;
    for (const executableName of executableNames) {
      const candidate = join(entry, executableName);
      if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
      const command = realpathSync.native(candidate);
      if (isInsideWorkspace(command, cwd)) continue;
      if (process.platform !== 'win32') {
        try {
          accessSync(command, constants.X_OK);
        } catch {
          continue;
        }
      }
      return command;
    }
  }
  return null;
}

function isInsideWorkspace(command: string, cwd: string): boolean {
  const canonicalCwd = existsSync(cwd) ? realpathSync.native(cwd) : resolve(cwd);
  const pathFromCwd = relative(canonicalCwd, command);
  return (
    pathFromCwd === '' ||
    (pathFromCwd !== '..' && !pathFromCwd.startsWith(`..${sep}`) && !isAbsolute(pathFromCwd))
  );
}

function trimToNull(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Map `npm:`/`git:` sources onto the user-scope install so the offline child can load them.
 * The child runs with `--offline`, and Pi resolves those sources into a temporary install dir;
 * when that dir is missing, offline mode skips the source without an error.
 * Sources that are not installed stay untouched so Pi still reports them normally.
 * Parsing and install paths come from Pi's own package manager so they stay in sync.
 */
function resolveInstalledExtensionSource(source: string): string {
  if (!source.startsWith('npm:') && !source.startsWith('git:')) return source;
  const spec = source.slice(source.indexOf(':') + 1).trim();
  if (!spec) return source;
  try {
    const packageManager = new DefaultPackageManager({
      cwd: process.cwd(),
      agentDir: resolveConfigDir(),
      settingsManager: SettingsManager.inMemory(),
    });
    return packageManager.getInstalledPath(source, 'user') ?? source;
  } catch (error) {
    // Keep the raw source so Pi reports the problem instead of dropping the entry.
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[pi-channels] failed to resolve extension source ${source}: ${message}`);
    return source;
  }
}

/** Bridge extension allowlist: trimmed, de-duplicated, never a CLI flag. */
function normalizeExtensionSources(values: readonly string[] | undefined): string[] {
  const sources: string[] = [];
  const seen = new Set<string>();
  for (const value of values ?? []) {
    const source = trimToNull(typeof value === 'string' ? value : undefined);
    if (!source || source.startsWith('-') || seen.has(source)) continue;
    seen.add(source);
    sources.push(source);
  }
  return sources;
}
