import { describeToolError, SafeToolError } from '@amaster.ai/pi-shared';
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
  log?: (event: string, data?: Record<string, unknown>, level?: string) => void;
};

type AdapterFactory = (config: AdapterConfig, context: AdapterFactoryContext) => ChannelAdapter;

const adapterFactories: Record<string, AdapterFactory> = {
  dingtalk: createDingTalkAdapter,
  feishu: createFeishuAdapter,
  webhook: createWebhookAdapter,
  wecom: createWeComAdapter,
};

// A timed-out adapter still owns its name until cleanup actually settles.
async function waitForAdapter<T>(work: Promise<T>, timeoutMs = 10000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('Channel adapter timed out.')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type Registration = {
  adapter: ChannelAdapter;
  fingerprint?: string;
  requiresRoute?: boolean;
  listening?: boolean;
  starting?: Promise<void>;
  stopping?: Promise<void>;
};

export class ChannelRegistry {
  private active = new Map<string, Registration>();
  private retiring = new Map<string, Registration>();
  private shutdown: Promise<void> | undefined;
  private routes = new Map<string, ChannelRouteConfig>();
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
    const active = this.active;
    await shutdown;
    if (active !== this.active) return;
    this.errors = [];

    this.loadRoutes(config);

    for (const [name, adapterConfig] of Object.entries(config.adapters ?? {})) {
      if (active !== this.active) return;
      await this.loadAdapter(name, adapterConfig, cwd);
    }
  }

  loadRoutes(config: ChannelConfig): void {
    this.routes = new Map(Object.entries(config.routes ?? {}));
  }

  async loadAdapter(
    name: string,
    config: AdapterConfig,
    cwd: string,
    routes?: ChannelConfig['routes'],
  ) {
    if (this.shutdown) return;
    const active = this.active;
    const fingerprint = JSON.stringify(config);
    // Publish a connection and its routes together. A caller keeps its own policy
    // even if another request reuses the connection before this one resumes.
    const scoped = routes && Object.entries(routes).filter(([, route]) => route.adapter === name);
    const bind = (entry: Registration) => {
      if (scoped) {
        for (const [alias, route] of this.routes) {
          if (route.adapter === name) this.routes.delete(alias);
        }
        for (const [alias, route] of scoped) this.routes.set(alias, route);
      }
      active.set(name, entry);
      return { entry, routes: scoped };
    };
    const current = active.get(name);
    if (current?.fingerprint === fingerprint) return bind(current);
    this.errors = this.errors.filter((error) => error.adapter !== name);
    const factory = adapterFactories[config.type];
    if (!factory) {
      this.errors.push({ adapter: name, error: `Unknown adapter type: ${config.type}` });
      return;
    }
    const previous = current ?? this.retiring.get(name);
    if (previous) await waitForAdapter(this.stopAdapter(name, previous));
    if (active !== this.active || active.has(name)) return;
    try {
      const context: AdapterFactoryContext = this.log
        ? {
            cwd,
            log: (event, data, level) =>
              this.log?.(event, { adapter: name, ...(data ?? {}) }, level),
          }
        : { cwd };
      return bind({
        adapter: factory(config, context),
        fingerprint,
        requiresRoute: isCredentialedWebhook(config),
      });
    } catch (error) {
      this.errors.push({ adapter: name, error: errorMessage(error) });
    }
  }

  async ensureAdapter(name: string, config: ChannelConfig | undefined, cwd: string) {
    if (!config) {
      const existing = this.active.get(name);
      if (!existing) throw Error(`No adapter "${name}"`);
      return { entry: existing, routes: undefined };
    }
    const adapterConfig = config.adapters?.[name];
    if (!adapterConfig) {
      this.errors = this.errors.filter((error) => error.adapter !== name);
      this.errors.push({ adapter: name, error: `No adapter config "${name}"` });
      return;
    }
    return this.loadAdapter(name, adapterConfig, cwd, config.routes ?? {});
  }

  hasListeners() {
    for (const entry of this.active.values()) if (entry.listening) return true;
    return false;
  }

  async startListening(adapterName?: string): Promise<void> {
    for (const [name, entry] of this.active) {
      if (adapterName && name !== adapterName) continue;
      const starting = this.startAdapter(name, entry);
      if (starting) await waitForAdapter(starting);
      if (adapterName) return;
    }
  }

  private startAdapter(name: string, entry: Registration) {
    const { adapter } = entry;
    if (!adapter.start || adapter.direction === 'outgoing') return;
    if (entry.starting) return entry.starting;
    entry.listening = true;
    const listen = async (message: IncomingMessage) => {
      if (this.active.get(name) !== entry) return;
      try {
        await this.onIncoming({ ...message, adapter: name });
      } catch (error) {
        this.errors.push({
          adapter: name,
          error: `Incoming handler failed: ${errorMessage(error)}`,
        });
      }
    };
    entry.starting = (async () => {
      try {
        await adapter.start?.(listen);
      } catch (error) {
        if (this.active.get(name) !== entry) return;
        entry.listening = false;
        this.errors.push({ adapter: name, error: `Failed to start: ${errorMessage(error)}` });
      }
    })();
    return entry.starting.finally(() => {
      delete entry.starting;
    });
  }

  private stopAdapter(name: string, entry: Registration): Promise<void> {
    if (entry.stopping) return entry.stopping;
    this.active.delete(name);
    this.retiring.set(name, entry);
    const { adapter } = entry;
    // Install both stopping and shutdown before a stop callback can reenter the registry.
    entry.stopping = Promise.resolve()
      .then(async () => {
        // Some adapters need stop to release connect. Others finish opening after stop.
        await adapter.stop?.();
        if (entry.starting) {
          await entry.starting;
          await adapter.stop?.();
        }
        this.retiring.delete(name);
      })
      .finally(() => {
        delete entry.stopping;
      });
    return entry.stopping;
  }

  stopAll(): Promise<void> {
    const previous = this.active;
    this.active = new Map();
    if (this.shutdown) return this.shutdown;
    const stops = [...this.retiring, ...previous].map(([name, entry]) =>
      this.stopAdapter(name, entry),
    );
    previous.clear();
    this.shutdown = waitForAdapter(Promise.allSettled(stops))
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
    const active = this.active;
    const current = active.get(name);
    if (current?.adapter === adapter) return true;
    const previous = current ?? this.retiring.get(name);
    const install = () => {
      if (active !== this.active || active.has(name)) return false;
      const entry = { adapter };
      active.set(name, entry);
      void this.startAdapter(name, entry);
      return true;
    };
    return previous ? waitForAdapter(this.stopAdapter(name, previous)).then(install) : install();
  }

  unregister(name: string): boolean {
    const entry = this.active.get(name);
    if (!entry) return false;
    void this.stopAdapter(name, entry).catch(() => {
      this.errors.push({ adapter: name, error: 'Failed to stop adapter' });
    });
    return true;
  }

  resolveMessage(message: ChannelMessage, config?: ChannelConfig): ChannelMessage {
    const route = config ? config.routes?.[message.adapter] : this.routes.get(message.adapter);
    return route
      ? { ...message, adapter: route.adapter, recipient: message.recipient || route.recipient }
      : message;
  }

  send(message: ChannelMessage, signal?: AbortSignal): Promise<SendResult> {
    return this.deliver(this.resolveMessage(message), signal);
  }

  // Inbound replies already identify a concrete connection, never an outbound alias.
  async sendReply(
    message: ChannelMessage,
  ): Promise<SendResult & { pending?: Promise<SendResult> }> {
    const controller = new AbortController();
    const delivery = this.deliver(message, controller.signal);
    try {
      return await waitForAdapter(delivery, 30000);
    } catch {
      controller.abort();
      console.error('[pi-channels] Could not confirm reply delivery.');
      return {
        ok: false,
        error: 'Reply delivery unconfirmed.',
        pending: delivery.catch(() => ({ ok: false })),
      };
    }
  }

  async deliver(
    message: ChannelMessage,
    signal?: AbortSignal,
    routes: Iterable<[string, ChannelRouteConfig]> = this.routes,
  ): Promise<SendResult> {
    const { adapter, requiresRoute } = this.active.get(message.adapter) ?? {};
    if (requiresRoute && !hasDestination(routes, message)) {
      const error = 'Credentialed webhook destinations must use a configured route.';
      this.log?.(
        'message_send_failed',
        { adapter: message.adapter, source: message.source },
        'ERROR',
      );
      return { ok: false, error };
    }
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

  getRegistration(name: string) {
    return this.active.get(name);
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
    for (const [name, { adapter }] of this.active) {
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
}

function isCredentialedWebhook(config: AdapterConfig): boolean {
  return (
    config.type === 'webhook' &&
    (Boolean(config.secret) ||
      (config.headers !== null &&
        typeof config.headers === 'object' &&
        !Array.isArray(config.headers) &&
        Object.keys(config.headers).length > 0))
  );
}

function hasDestination(routes: Iterable<[string, ChannelRouteConfig]>, message: ChannelMessage) {
  for (const [, route] of routes) {
    if (
      route.adapter === message.adapter &&
      route.recipient &&
      route.recipient === message.recipient
    )
      return true;
  }
  return false;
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
