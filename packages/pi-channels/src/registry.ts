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

export class ChannelRegistry {
  private listening = new Set<string>();
  private adapters = new Map<string, ChannelAdapter>();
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
    await this.stopAll();
    this.routes.clear();
    this.credentialedWebhookRecipients.clear();
    this.errors = [];

    this.loadRoutes(config);

    for (const [name, adapterConfig] of Object.entries(config.adapters ?? {})) {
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
    await previous?.stop?.();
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
      if (!adapter.start || adapter.direction === 'outgoing') continue;
      try {
        await adapter.start((message: IncomingMessage) => {
          const withAdapter = { ...message, adapter: name };
          try {
            const maybePromise = this.onIncoming(withAdapter);
            if (maybePromise instanceof Promise) {
              maybePromise.catch((error) => {
                this.errors.push({
                  adapter: name,
                  error: `Incoming handler failed: ${errorMessage(error)}`,
                });
              });
            }
          } catch (error) {
            this.errors.push({
              adapter: name,
              error: `Incoming handler failed: ${errorMessage(error)}`,
            });
          }
        });
        if (this.adapters.get(name) === adapter) this.listening.add(name);
      } catch (error) {
        this.errors.push({ adapter: name, error: `Failed to start: ${errorMessage(error)}` });
      }
    }
  }

  async stopAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.stop?.();
    }
    this.adapters.clear();
    this.listening.clear();
    this.adapterFingerprints.clear();
  }

  register(name: string, adapter: ChannelAdapter): boolean | Promise<boolean> {
    const previous = this.adapters.get(name);
    if (previous === adapter) return true;
    if (previous?.stop) {
      return Promise.resolve(previous.stop()).then(() => {
        if (this.adapters.get(name) !== previous) return false;
        return this.installRuntimeAdapter(name, adapter);
      });
    }
    return this.installRuntimeAdapter(name, adapter);
  }

  private installRuntimeAdapter(name: string, adapter: ChannelAdapter): boolean {
    this.adapterFingerprints.delete(name);
    this.adapters.set(name, adapter);
    this.listening.delete(name);
    if (adapter.start && adapter.direction !== 'outgoing') {
      this.listening.add(name);
      adapter
        .start((message) => this.onIncoming({ ...message, adapter: name }))
        .catch((error) => {
          if (this.adapters.get(name) === adapter) this.listening.delete(name);
          this.errors.push({ adapter: name, error: `Failed to start: ${errorMessage(error)}` });
        });
    }
    return true;
  }

  unregister(name: string): boolean {
    const adapter = this.adapters.get(name);
    adapter?.stop?.();
    this.listening.delete(name);
    return this.adapters.delete(name);
  }

  async send(message: ChannelMessage, signal?: AbortSignal): Promise<SendResult> {
    const resolved = this.resolve(message.adapter, message.recipient);
    const allowedWebhookRecipients = this.credentialedWebhookRecipients.get(resolved.adapter);
    if (allowedWebhookRecipients && !allowedWebhookRecipients.has(resolved.recipient)) {
      const error = 'Credentialed webhook destinations must use a configured route.';
      this.log?.(
        'message_send_failed',
        { adapter: resolved.adapter, source: message.source },
        'ERROR',
      );
      return { ok: false, error };
    }
    const adapter = this.adapters.get(resolved.adapter);
    if (!adapter) {
      const error = `No adapter "${resolved.adapter}"`;
      this.log?.('message_send_failed', { adapter: resolved.adapter, error }, 'ERROR');
      return { ok: false, error };
    }
    if (adapter.direction === 'incoming') {
      const error = `Adapter "${resolved.adapter}" is incoming-only`;
      this.log?.('message_send_failed', { adapter: resolved.adapter, error }, 'ERROR');
      return { ok: false, error };
    }
    if (!adapter.send) {
      const error = `Adapter "${resolved.adapter}" cannot send`;
      this.log?.('message_send_failed', { adapter: resolved.adapter, error }, 'ERROR');
      return { ok: false, error };
    }

    try {
      this.log?.('message_send_start', {
        adapter: resolved.adapter,
        source: message.source,
      });
      const outbound = { ...message, adapter: resolved.adapter, recipient: resolved.recipient };
      if (signal) await adapter.send(outbound, signal);
      else await adapter.send(outbound);
      this.log?.('message_send_ok', {
        adapter: resolved.adapter,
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
          adapter: resolved.adapter,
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
    return this.adapters.get(name);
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

  private resolve(adapterName: string, recipient: string): { adapter: string; recipient: string } {
    return this.resolveTarget(adapterName, recipient);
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
