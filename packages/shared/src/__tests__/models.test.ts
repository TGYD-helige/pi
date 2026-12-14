import {
  type Context,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import {
  fauxAssistantMessage,
  registerFauxProvider,
  streamSimple,
} from '@earendil-works/pi-ai/compat';
import { afterEach, describe, expect, it } from 'vitest';
import {
  completeModelRequest,
  type ModelTelemetrySpan,
  resolveActiveTelemetrySpan,
  streamModelRequest,
} from '../models.js';

const context: Context = {
  messages: [{ role: 'user', content: 'Summarize.', timestamp: 0 }],
};
const text = (message: { content: Array<{ type: string; text?: string }> }) =>
  message.content.map((part) => part.text ?? '').join('');

describe('models', () => {
  const providers: Array<{ unregister(): void }> = [];
  afterEach(() => {
    for (const provider of providers.splice(0)) provider.unregister();
  });

  function fauxModel(name: string) {
    const provider = registerFauxProvider({ provider: name });
    providers.push(provider);
    return provider;
  }

  it.each([
    'stream',
    'complete',
  ])('%s reaches a provider known only to the registry', async (kind) => {
    const backing = fauxModel(`pi-shared-registry-${kind}`);
    const seen: Array<SimpleStreamOptions | undefined> = [];
    backing.setResponses([
      (_context, options) => {
        seen.push(options);
        return fauxAssistantMessage('from registry');
      },
    ]);
    // pi-ai compat has no provider for this api, like a pi.registerProvider() extension.
    const model = { ...backing.getModel(), api: 'pi-shared-extension-api' } as Model<string>;
    // Like Pi's ModelRegistry, the methods need their receiver.
    const registry = {
      backing: backing.getModel(),
      streamSimple(this: { backing: Model<string> }, _m: Model<string>, c: Context, o?: object) {
        return streamSimple(this.backing, c, o);
      },
    };
    const auth = { apiKey: 'resolved-once' };
    const result =
      kind === 'stream'
        ? await streamModelRequest(registry, model, context, {}, auth).result()
        : await completeModelRequest(registry, model, context, {}, auth);
    expect(text(result)).toBe('from registry');
    // The registry resolves credentials per request instead of reusing a pre-resolved key.
    expect(seen[0]?.apiKey).toBeUndefined();
  });

  it.each([
    'stream',
    'complete',
  ])('%s falls back to compat with resolved credentials before Pi 0.86', async (kind) => {
    const provider = fauxModel(`pi-shared-compat-${kind}`);
    const seen: Array<SimpleStreamOptions | undefined> = [];
    provider.setResponses([
      (_context, options) => {
        seen.push(options);
        return fauxAssistantMessage('from compat');
      },
    ]);
    const auth = { apiKey: 'resolved-key', headers: { 'x-test': 'header' } };
    const result =
      kind === 'stream'
        ? await streamModelRequest({}, provider.getModel(), context, {}, auth).result()
        : await completeModelRequest({}, provider.getModel(), context, {}, auth);
    expect(text(result)).toBe('from compat');
    expect(seen[0]).toMatchObject({ apiKey: 'resolved-key', headers: { 'x-test': 'header' } });
  });

  it('resolveActiveTelemetrySpan requests span context over pi.events and tolerates absent listeners', () => {
    expect(resolveActiveTelemetrySpan(undefined)).toBeUndefined();

    const silentBus = { emit: () => {} };
    expect(resolveActiveTelemetrySpan(silentBus, { producer: 'pi-goal' })).toBeUndefined();

    const fakeSpan = {
      startSpan: async () => undefined,
      addLink: () => {},
      addEvent: () => {},
      setAttributes: () => {},
      setStatus: () => {},
    };
    const received: Array<{ channel: string; data: unknown }> = [];
    const respondingBus = {
      emit(channel: string, data: unknown) {
        received.push({ channel, data });
        (data as { respond: (value: unknown) => void }).respond(fakeSpan);
      },
    };
    const resolved = resolveActiveTelemetrySpan(respondingBus, {
      parentToolCallId: 'call-1',
      producer: 'pi-goal',
      operation: 'evaluate',
    });
    expect(resolved).toBe(fakeSpan);
    expect(received).toHaveLength(1);
    expect(received[0]?.channel).toBe('pi-telemetry:span-context');
    expect(received[0]?.data).toMatchObject({
      parentToolCallId: 'call-1',
      producer: 'pi-goal',
      operation: 'evaluate',
    });
  });

  it('observes fallback pi.ai.request once on compat and suppresses late async duplicate spans', async () => {
    const provider = fauxModel('pi-shared-telemetry-fallback');
    provider.setResponses([() => fauxAssistantMessage('telemetry reply')]);

    const startedSpans: Array<{
      name: string;
      attributes: Record<string, unknown>;
      events: Array<{ name: string; attributes?: Record<string, unknown> }>;
      status?: unknown;
    }> = [];
    const telemetry = {
      metrics: { tag: 'preserved' },
      startSpan: async <T>(
        opts: { name: string; attributes?: Record<string, unknown> },
        cb: (span: any) => T | Promise<T>,
      ): Promise<T> => {
        const record = {
          name: opts.name,
          attributes: { ...(opts.attributes ?? {}) },
          events: [] as Array<{ name: string; attributes?: Record<string, unknown> }>,
          status: undefined as unknown,
        };
        startedSpans.push(record);
        const span = {
          startSpan: telemetry.startSpan,
          addEvent: (name: string, attributes?: Record<string, unknown>) =>
            record.events.push({ name, ...(attributes ? { attributes } : {}) }),
          setAttributes: (attrs: Record<string, unknown>) =>
            Object.assign(record.attributes, attrs),
          setStatus: (status: unknown) => {
            record.status = status;
          },
        };
        return await cb(span);
      },
      addEvent() {},
      setAttributes() {},
      setStatus() {},
    };

    // 1. Compat fallback with completeModelRequest + telemetry emits one pi.ai.request span.
    const result = await completeModelRequest(
      {},
      provider.getModel(),
      context,
      { telemetry },
      { apiKey: 'test-key' },
    );
    expect(text(result)).toBe('telemetry reply');
    expect(startedSpans).toHaveLength(1);
    expect(startedSpans[0]?.name).toBe('pi.ai.request');
    expect(startedSpans[0]?.attributes.stop).toBe('stop');
    expect(startedSpans[0]?.events.some((e) => e.name === 'pi.ai.first_chunk')).toBe(true);

    // 2. Late async pi.ai.request started on detector after fallbackActive is suppressed.
    provider.setResponses([() => fauxAssistantMessage('async guarded')]);
    let seenMetrics: unknown;
    const registry = {
      streamSimple(m: Model<string>, c: Context, o?: SimpleStreamOptions) {
        seenMetrics = (o?.telemetry as { metrics?: unknown } | undefined)?.metrics;
        const stream = streamSimple(m, c, o);
        queueMicrotask(() => {
          void o?.telemetry?.startSpan({ name: 'pi.ai.request' }, () => {});
        });
        return stream;
      },
    };
    const res2 = await completeModelRequest(
      registry,
      provider.getModel(),
      context,
      { telemetry },
      { apiKey: 'test-key' },
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(text(res2)).toBe('async guarded');
    expect(seenMetrics).toEqual({ tag: 'preserved' });
    expect(startedSpans).toHaveLength(2);
  });

  it('never breaks streaming when a stub telemetry span throws or does not invoke callback synchronously', async () => {
    const provider = fauxModel('pi-shared-telemetry-broken');
    provider.setResponses([() => fauxAssistantMessage('still delivered')]);
    const brokenTelemetry = {
      startSpan: async () => {
        throw new Error('broken telemetry');
      },
      addEvent() {
        throw new Error('broken event');
      },
      setAttributes() {
        throw new Error('broken attrs');
      },
      setStatus() {
        throw new Error('broken status');
      },
    };
    const result = await completeModelRequest(
      {},
      provider.getModel(),
      context,
      { telemetry: brokenTelemetry },
      { apiKey: 'test-key' },
    );
    expect(text(result)).toBe('still delivered');
  });

  it('accepts frozen telemetry spans and frozen propagation objects (such as NOOP_TELEMETRY_CONTEXT)', async () => {
    const provider = fauxModel('pi-shared-telemetry-frozen');
    provider.setResponses([() => fauxAssistantMessage('frozen ok')]);
    let injectedArg: unknown;
    const frozenPropagation = Object.freeze({
      inject(ctx: unknown) {
        injectedArg = ctx;
        return { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' };
      },
      extract() {
        return undefined;
      },
    });
    const frozenTelemetry: ModelTelemetrySpan & { propagation: typeof frozenPropagation } =
      Object.freeze({
        propagation: frozenPropagation,
        startSpan<T>(
          _opts: { name: string },
          cb: (span: ModelTelemetrySpan) => T | Promise<T>,
        ): Promise<T> {
          return Promise.resolve(cb(frozenTelemetry));
        },
        addEvent() {},
        setAttributes() {},
        setStatus() {},
      });

    let seenCarrier: unknown;
    const registry = {
      streamSimple(m: Model<string>, c: Context, o?: SimpleStreamOptions) {
        const tel = o?.telemetry as unknown as {
          propagation?: { inject?: (ctx: unknown) => unknown };
        };
        seenCarrier = tel?.propagation?.inject?.(tel);
        return streamSimple(m, c, o);
      },
    };
    const result = await completeModelRequest(
      registry,
      provider.getModel(),
      context,
      { telemetry: frozenTelemetry },
      { apiKey: 'test-key' },
    );
    expect(text(result)).toBe('frozen ok');
    expect(injectedArg).toBe(frozenTelemetry);
    expect(seenCarrier).toEqual({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    });
  });

  it('observes events queued synchronously before streamSimple returns', async () => {
    const provider = fauxModel('pi-shared-telemetry-sync-queue');
    const finalMsg = fauxAssistantMessage('queued synchronously');
    const observedEvents: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
    const finalAttrs: Record<string, unknown> = {};
    const telemetry: ModelTelemetrySpan = {
      startSpan(_opts, cb) {
        return Promise.resolve(
          cb({
            startSpan: telemetry.startSpan,
            addEvent(name, attrs) {
              observedEvents.push({ name, ...(attrs ? { attrs } : {}) });
            },
            setAttributes(attrs) {
              Object.assign(finalAttrs, attrs);
            },
            setStatus() {},
          }),
        );
      },
      addEvent() {},
      setAttributes() {},
      setStatus() {},
    };

    const makePreFilledStream = () => {
      const s = createAssistantMessageEventStream();
      s.push({ type: 'start', partial: finalMsg });
      s.push({
        type: 'text_end',
        contentIndex: 0,
        content: 'queued synchronously',
        partial: finalMsg,
      });
      s.push({ type: 'done', reason: 'stop', message: finalMsg });
      return s;
    };

    // 1) completeModelRequest only awaits .result() without iterating: must still observe pre-filled events.
    const completed = await completeModelRequest(
      { streamSimple: () => makePreFilledStream() },
      provider.getModel(),
      context,
      { telemetry },
      { apiKey: 'test-key' },
    );
    expect(text(completed)).toBe('queued synchronously');
    expect(observedEvents.filter((e) => e.name === 'pi.ai.first_chunk')).toHaveLength(1);
    expect(observedEvents.filter((e) => e.name === 'pi.ai.block')).toHaveLength(1);
    expect(finalAttrs.stop).toBe('stop');

    // 2) streamModelRequest iterated by caller: must deliver all 3 events intact without double-counting.
    observedEvents.length = 0;
    for (const k of Object.keys(finalAttrs)) delete finalAttrs[k];
    const stream = streamModelRequest(
      { streamSimple: () => makePreFilledStream() },
      provider.getModel(),
      context,
      { telemetry },
      { apiKey: 'test-key' },
    );
    const received: unknown[] = [];
    for await (const ev of stream) received.push(ev);
    expect(received).toHaveLength(3);
    expect(observedEvents.filter((e) => e.name === 'pi.ai.first_chunk')).toHaveLength(1);
    expect(observedEvents.filter((e) => e.name === 'pi.ai.block')).toHaveLength(1);
    expect(finalAttrs.stop).toBe('stop');
  });
});
