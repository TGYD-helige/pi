import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describeToolError, SafeToolError } from '@amaster.ai/pi-shared';
import { resolveHome } from '@amaster.ai/pi-shared/settings';
import { createDingTalkAdapter } from './adapters/dingtalk.js';
import { createFeishuAdapter } from './adapters/feishu.js';
import { createWebhookAdapter } from './adapters/webhook.js';
import { createWeComAdapter } from './adapters/wecom.js';
import type {
  AdapterConfig,
  AdapterDirection,
  ChannelAdapter,
  ChannelConfig,
  ChannelMessage,
  ChannelRouteConfig,
  IncomingMessage,
  OnIncomingMessage,
  SendResult,
} from './types.js';

export type AdapterFactoryContext = {
  cwd: string;
  claimWeCom?: (botId: string) => () => void;
  log?: (event: string, data?: Record<string, unknown>, level?: string) => void;
};

type AdapterFactory = (
  config: AdapterConfig,
  context: AdapterFactoryContext,
) => Promise<ChannelAdapter> | ChannelAdapter;

const adapterFactories: Record<string, AdapterFactory> = {
  dingtalk: createDingTalkAdapter,
  feishu: createFeishuAdapter,
  webhook: createWebhookAdapter,
  wecom: createWeComAdapter,
};

// WeCom replaces an existing socket when the same bot connects again.
// A per-bot SQLite lock is released by the OS even if the process is killed.
function claimWeCom(botId: string) {
  const dir = join(resolveHome(), 'roam', 'pi-channels');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(botId).digest('hex');
  const db = new DatabaseSync(join(dir, `wecom-${key}.sqlite`));
  try {
    db.exec('BEGIN EXCLUSIVE');
    return () => db.close();
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5)
      throw Error('Another Pi session owns this WeCom bot. Close it and reload the channel.');
    throw error;
  }
}

// A timed-out adapter still owns its name until cleanup actually settles.
async function waitForAdapter<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('Channel adapter lifecycle timed out.')), 10000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class ChannelRegistry {
  private listening = new Set<string>();
  private adapters = new Map<string, ChannelAdapter>();
  private starting = new Map<ChannelAdapter, Promise<void>>();
  private retiring = new Map<string, ChannelAdapter>();
  private stopping = new Map<ChannelAdapter, Promise<void>>();
  private shutdown: Promise<void> | undefined;
  private adapterFingerprints = new Map<string, string>();
  private routes = new Map<string, ChannelRouteConfig>();
  private credentialedWebhookRecipients = new Map<string, Set<string>>();
  private errors: Array<{ adapter: string; error: string }> = [];
  private onIncoming: OnIncomingMessage = () => undefined;
  private log?: (event: string, data?: Record<string, unknown>, level?: string) => void;

  setLogger(log: (event: string, data?: Record<string, unknown>, level?: string) => void): void {
    this.log = log;
  }

  setOnIncoming(onIncoming: OnIncomingMessage): void {
    this.onIncoming = onIncoming;
  }

  async loadConfig(config: ChannelConfig, cwd: string): Promise<void> {
    const shutdown = this.stopAll();
    const adapters = this.adapters;
    await shutdown;
    if (adapters !== this.adapters) return;
    this.routes.clear();
    this.credentialedWebhookRecipients.clear();
    this.errors = [];

    this.loadRoutes(config);

    for (const [name, adapterConfig] of Object.entries(config.adapters ?? {})) {
      if (adapters !== this.adapters) return;
      await this.loadAdapter(name, adapterConfig, cwd);
    }
  }

  loadRoutes(config: ChannelConfig): void {
    this.routes.clear();
    for (const [alias, target] of Object.entries(config.routes ?? {})) {
      this.routes.set(alias, target);
    }
  }

  async loadAdapter(name: string, config: AdapterConfig, cwd: string): Promise<void> {
    if (this.shutdown) return;
    const adapters = this.adapters;
    this.setCredentialedWebhookPolicy(name, config);
    const fingerprint = JSON.stringify(config);
    if (this.adapters.has(name) && this.adapterFingerprints.get(name) === fingerprint) return;
    this.errors = this.errors.filter((error) => error.adapter !== name);
    const factory = adapterFactories[config.type];
    if (!factory) {
      this.errors.push({ adapter: name, error: `Unknown adapter type: ${config.type}` });
      return;
    }
    const previous = this.adapters.get(name);
    const retiring = previous ?? this.retiring.get(name);
    if (retiring) await waitForAdapter(this.stopAdapter(name, retiring));
    if (adapters !== this.adapters || adapters.get(name) !== previous) return;
    this.listening.delete(name);
    this.adapters.delete(name);
    this.adapterFingerprints.delete(name);
    try {
      const context: AdapterFactoryContext = this.log
        ? {
            cwd,
            log: (event, data, level) =>
              this.log?.(event, { adapter: name, ...(data ?? {}) }, level),
          }
        : { cwd };
      if (config.type === 'wecom') context.claimWeCom = claimWeCom;
      const adapter = await factory(config, context);
      if (adapters !== this.adapters || adapters.has(name)) {
        await waitForAdapter(this.stopAdapter(name, adapter));
        return;
      }
      this.adapters.set(name, adapter);
      this.adapterFingerprints.set(name, fingerprint);
    } catch (error) {
      this.errors.push({ adapter: name, error: errorMessage(error) });
    }
  }

  async ensureAdapter(name: string, config: ChannelConfig, cwd: string): Promise<void> {
    const adapterConfig = config.adapters?.[name];
    if (!adapterConfig) {
      this.errors = this.errors.filter((error) => error.adapter !== name);
      this.errors.push({ adapter: name, error: `No adapter config "${name}"` });
      return;
    }
    await this.loadAdapter(name, adapterConfig, cwd);
  }

  hasListeners() {
    return this.listening.size > 0;
  }

  async startListening(adapterName?: string): Promise<void> {
    for (const [name, adapter] of this.adapters) {
      if (adapterName && name !== adapterName) continue;
      const starting = this.startAdapter(name, adapter);
      if (starting) await waitForAdapter(starting);
    }
  }

  private startAdapter(name: string, adapter: ChannelAdapter): Promise<void> | undefined {
    if (!adapter.start || adapter.direction === 'outgoing' || this.stopping.has(adapter)) return;
    const pending = this.starting.get(adapter);
    if (pending) return pending;
    this.listening.add(name);
    const listen = async (message: IncomingMessage) => {
      if (this.getAdapter(name) !== adapter) return;
      try {
        await this.onIncoming({ ...message, adapter: name });
      } catch (error) {
        this.errors.push({
          adapter: name,
          error: `Incoming handler failed: ${errorMessage(error)}`,
        });
      }
    };
    const open = async () => adapter.start?.(listen);
    const start = open()
      .catch((error) => {
        if (this.getAdapter(name) !== adapter) return;
        this.listening.delete(name);
        this.errors.push({ adapter: name, error: `Failed to start: ${errorMessage(error)}` });
      })
      .finally(() => this.starting.delete(adapter));
    this.starting.set(adapter, start);
    return start;
  }

  private stopAdapter(name: string, adapter: ChannelAdapter): Promise<void> {
    const pending = this.stopping.get(adapter);
    if (pending) return pending;
    // Keep the name reserved on failure. A later shutdown or replacement retries cleanup.
    this.retiring.set(name, adapter);
    const done = Promise.resolve(this.starting.get(adapter))
      .then(() => adapter.stop?.())
      .then(() => {
        if (this.retiring.get(name) === adapter) this.retiring.delete(name);
      })
      .finally(() => this.stopping.delete(adapter));
    this.stopping.set(adapter, done);
    return done;
  }

  stopAll(): Promise<void> {
    // Detach synchronously so a pending replacement cannot start during teardown.
    const previous = this.adapters;
    this.adapters = new Map();
    this.listening.clear();
    this.adapterFingerprints.clear();
    if (this.shutdown) return this.shutdown;
    for (const [name, adapter] of this.retiring) this.stopAdapter(name, adapter);
    for (const [name, adapter] of previous) this.stopAdapter(name, adapter);
    previous.clear(); // End any startListening loop suspended on the previous map.
    this.shutdown = waitForAdapter(Promise.allSettled(this.stopping.values()))
      .then((results) => {
        const failure = results.find((result) => result.status === 'rejected');
        if (failure) throw failure.reason;
      })
      .finally(() => {
        this.shutdown = undefined;
      });
    return this.shutdown;
  }

  register(name: string, adapter: ChannelAdapter): boolean | Promise<boolean> {
    if (this.shutdown) return false;
    const adapters = this.adapters;
    const previous = adapters.get(name);
    const retiring = this.stopping.get(adapter);
    const removed = this.retiring.get(name);
    if (previous === adapter) return !retiring && !removed;
    if (!retiring && !removed && !previous?.stop) return this.installRuntimeAdapter(name, adapter);

    // A removed instance may be registered again before its own stop completes.
    const old = removed ?? previous;
    const release = old && this.stopAdapter(name, old);
    return waitForAdapter(Promise.all([retiring, release])).then(() => {
      if (adapters !== this.adapters || adapters.get(name) !== previous) return false;
      return this.installRuntimeAdapter(name, adapter);
    });
  }

  private installRuntimeAdapter(name: string, adapter: ChannelAdapter): boolean {
    this.adapterFingerprints.delete(name);
    this.adapters.set(name, adapter);
    this.listening.delete(name);
    void this.startAdapter(name, adapter);
    return true;
  }

  unregister(name: string): boolean {
    const adapter = this.adapters.get(name);
    if (adapter)
      void this.stopAdapter(name, adapter).catch(() => {
        this.errors.push({ adapter: name, error: 'Failed to stop adapter' });
      });
    this.listening.delete(name);
    return this.adapters.delete(name);
  }

  async send(message: ChannelMessage, signal?: AbortSignal): Promise<SendResult> {
    return this.sendReply(
      { ...message, ...this.resolveTarget(message.adapter, message.recipient) },
      signal,
    );
  }

  // Inbound replies already identify a concrete connection, never an outbound alias.
  async sendReply(message: ChannelMessage, signal?: AbortSignal): Promise<SendResult> {
    const allowedWebhookRecipients = this.credentialedWebhookRecipients.get(message.adapter);
    if (allowedWebhookRecipients && !allowedWebhookRecipients.has(message.recipient)) {
      const error = 'Credentialed webhook destinations must use a configured route.';
      this.log?.(
        'message_send_failed',
        { adapter: message.adapter, source: message.source },
        'ERROR',
      );
      return { ok: false, error };
    }
    const adapter = this.getAdapter(message.adapter);
    if (!adapter) {
      const error = `No adapter "${message.adapter}"`;
      this.log?.('message_send_failed', { adapter: message.adapter, error }, 'ERROR');
      return { ok: false, error };
    }
    if (adapter.direction === 'incoming') {
      const error = `Adapter "${message.adapter}" is incoming-only`;
      this.log?.('message_send_failed', { adapter: message.adapter, error }, 'ERROR');
      return { ok: false, error };
    }
    if (!adapter.send) {
      const error = `Adapter "${message.adapter}" cannot send`;
      this.log?.('message_send_failed', { adapter: message.adapter, error }, 'ERROR');
      return { ok: false, error };
    }

    try {
      this.log?.('message_send_start', {
        adapter: message.adapter,
        source: message.source,
      });
      if (signal) await adapter.send(message, signal);
      else await adapter.send(message);
      this.log?.('message_send_ok', {
        adapter: message.adapter,
        source: message.source,
      });
      return { ok: true };
    } catch (error) {
      if (signal?.aborted) throw error;
      const failure = describeToolError(
        'Channel send',
        error,
        'Delivery may have completed. Inspect delivery state before retrying.',
      );
      if (
        error instanceof Error &&
        !(error instanceof SafeToolError) &&
        error.message.startsWith('Outbound URL must use a public HTTP(S) destination.')
      )
        failure.error = 'Outbound URL must use a public HTTP(S) destination.';
      this.log?.(
        'message_send_failed',
        {
          adapter: message.adapter,
          source: message.source,
          errorCategory: failure.errorCategory,
          ...(failure.httpStatus ? { httpStatus: failure.httpStatus } : {}),
        },
        'ERROR',
      );
      return { ok: false, ...failure };
    }
  }

  getAdapter(name: string): ChannelAdapter | undefined {
    const adapter = this.adapters.get(name);
    return adapter && !this.stopping.has(adapter) && this.retiring.get(name) !== adapter
      ? adapter
      : undefined;
  }

  list(): Array<{
    name: string;
    type: 'adapter' | 'route';
    adapter?: string;
    direction?: AdapterDirection;
    target?: string;
    label?: string;
  }> {
    const result: Array<{
      name: string;
      type: 'adapter' | 'route';
      adapter?: string;
      direction?: AdapterDirection;
      target?: string;
      label?: string;
    }> = [];
    for (const [name, adapter] of this.adapters) {
      result.push({ name, type: 'adapter', direction: adapter.direction });
    }
    for (const [name, route] of this.routes) {
      result.push({
        name,
        type: 'route',
        adapter: route.adapter,
        target: `${route.adapter} -> ${recipientForDisplay(route.recipient)}`,
        ...(route.name ? { label: route.name } : {}),
      });
    }
    return result;
  }

  getErrors(): Array<{ adapter: string; error: string }> {
    return [...this.errors];
  }

  resolveTarget(adapterName: string, recipient: string): { adapter: string; recipient: string } {
    const route = this.routes.get(adapterName);
    if (!route) return { adapter: adapterName, recipient };
    return { adapter: route.adapter, recipient: recipient || route.recipient };
  }

  private setCredentialedWebhookPolicy(name: string, config: AdapterConfig): void {
    const headers =
      config.headers && typeof config.headers === 'object' && !Array.isArray(config.headers)
        ? Object.keys(config.headers)
        : [];
    if (config.type !== 'webhook' || (!config.secret && headers.length === 0)) {
      this.credentialedWebhookRecipients.delete(name);
      return;
    }
    this.credentialedWebhookRecipients.set(
      name,
      new Set(
        [...this.routes.values()]
          .filter((route) => route.adapter === name && route.recipient)
          .map((route) => route.recipient),
      ),
    );
  }
}

function recipientForDisplay(recipient: string): string {
  try {
    const url = new URL(recipient);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return `${url.origin}/[redacted]`;
    }
  } catch {
    // Non-URL channel recipients are safe to display as configured.
  }
  return recipient;
}

export function errorMessage(error: unknown): string {
  const failure = describeToolError('Channel operation', error);
  return failure.cause ? `${failure.error} Cause: ${failure.cause}` : failure.error;
}
