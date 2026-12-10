import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context, Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import {
  streamSimple as compatStreamSimple,
  fauxAssistantMessage,
  registerFauxProvider,
} from '@earendil-works/pi-ai/compat';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, describe, expect, it, vi } from 'vitest';
import goalExtension from '../../../pi-goal/src/extension.js';
import telemetryExtension from '../extension.js';
import { OtelRuntimeEventExporter } from '../otel.js';
import { projectPhoenixSpan } from '../phoenix/mapping.js';

function createMockPi() {
  const emitter = new EventEmitter();
  const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
  const commands = new Map<string, { handler: (...args: any[]) => unknown }>();
  const flags = new Map<string, unknown>();
  const sentMessages: Array<{ content: string; options?: unknown }> = [];

  const pi = {
    events: {
      on(channel: string, listener: (value: unknown) => void) {
        emitter.on(channel, listener);
        return () => emitter.off(channel, listener);
      },
      emit(channel: string, value: unknown) {
        emitter.emit(channel, value);
      },
    },
    on(event: string, handler: (...args: any[]) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name: string, command: { handler: (...args: any[]) => unknown }) {
      commands.set(name, command);
    },
    registerFlag(name: string) {
      if (!flags.has(name)) flags.set(name, undefined);
    },
    getFlag(name: string) {
      return flags.get(name);
    },
    sendUserMessage(content: string, options?: unknown) {
      sentMessages.push({ content, options });
    },
  };

  async function trigger(event: string, payload: unknown, ctx: unknown) {
    for (const handler of handlers.get(event) ?? []) {
      await handler(payload, ctx);
    }
  }

  return { pi, commands, flags, sentMessages, trigger };
}

describe('upstream TelemetryContext integration with pi-goal', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  it('attaches upstream pi.ai.request child span under chat-turn with a single generation and payloads off', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'pi-telemetry-upstream-goal-'));
    cleanups.push(() => rmSync(workdir, { recursive: true, force: true }));

    const memory = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(memory)],
    });
    const exporter = new OtelRuntimeEventExporter(
      {
        enabled: true,
        endpoint: 'https://otel.example.test',
        flushAt: 20,
        flushIntervalMs: 5000,
        serviceName: 'pi-test',
        includePayloads: false,
      },
      { provider },
    );
    cleanups.push(() => {
      void exporter.close();
    });

    const otelModule = await import('../otel.js');
    vi.spyOn(otelModule, 'createTelemetryExporter').mockReturnValue(exporter);

    const faux = registerFauxProvider({ provider: 'pi-goal-telemetry-faux' });
    cleanups.push(() => faux.unregister());
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          JSON.stringify({ ok: true, impossible: false, reason: 'All tests passed.' }),
        ),
    ]);
    const model = faux.getModel();
    const models = createModels();
    models.setProvider(
      createProvider({
        id: model.provider,
        name: 'Faux Goal Provider',
        auth: {
          apiKey: {
            name: 'Test API key',
            resolve: async () => ({ auth: { apiKey: 'test-key' }, source: 'env' as const }),
          },
        },
        models: [model],
        api: {
          stream: (m, c, o) => compatStreamSimple(m, c, o),
          streamSimple: (m, c, o) => compatStreamSimple(m, c, o),
        },
      }),
    );

    const { pi, commands, trigger } = createMockPi();
    telemetryExtension(pi as any);
    goalExtension(pi as any, {
      model: { provider: model.provider, model: model.id },
    });

    const ctx = {
      cwd: workdir,
      hasUI: false,
      ui: {
        notify: vi.fn(),
        setStatus: vi.fn(),
        confirm: vi.fn(),
      },
      sessionManager: {
        getSessionId: () => 'session-goal-e2e',
        getEntries: () => [],
      },
      modelRegistry: {
        find: (p: string, id: string) => models.getModel(p, id),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
        streamSimple: (m: Model<string>, c: Context, o?: SimpleStreamOptions) =>
          models.streamSimple(m, c, o),
      },
    };

    await trigger('session_start', {}, ctx);
    // Activate an explicit goal before the turn finishes.
    await commands.get('goal')!.handler('All unit tests pass', ctx);

    await trigger('input', { text: 'Please run the unit tests and verify.' }, ctx);
    await trigger('turn_start', { timestamp: Date.now() }, ctx);
    await trigger(
      'agent_end',
      {
        messages: [
          { role: 'user', content: 'Please run the unit tests and verify.' },
          { role: 'assistant', content: [{ type: 'text', text: 'All unit tests passed.' }] },
        ],
      },
      ctx,
    );
    await trigger('agent_settled', { aborted: false }, ctx);
    await exporter.flush();

    const spans = memory.getFinishedSpans();
    const chatTurn = spans.find((span) => span.name === 'chat-turn');
    const aiRequests = spans.filter((span) => span.name === 'pi.ai.request');
    const generations = spans.filter(
      (span) => span.attributes['langfuse.observation.type'] === 'generation',
    );

    expect(chatTurn).toBeDefined();
    expect(aiRequests).toHaveLength(1);
    expect(generations).toHaveLength(1);

    const aiRequest = aiRequests[0]!;
    expect(aiRequest.spanContext().traceId).toBe(chatTurn!.spanContext().traceId);
    expect(aiRequest.parentSpanContext?.spanId).toBe(chatTurn!.spanContext().spanId);
    expect(aiRequest.attributes['langfuse.session.id']).toBe('session-goal-e2e');
    expect(aiRequest.attributes['langfuse.observation.model.name']).toBe(model.id);
    expect(aiRequest.attributes['langfuse.observation.metadata.producer']).toBe('pi-goal');
    expect(aiRequest.attributes['langfuse.observation.metadata.operation']).toBe('evaluate');
    expect(aiRequest.attributes['langfuse.observation.metadata.source']).toBe('pi-ai');
    expect(aiRequest.attributes.provider).toBe(model.provider);
    expect(aiRequest.attributes.stop).toBe('stop');
    expect(aiRequest.events.map((event) => event.name)).toContain('pi.ai.first_chunk');
    expect(aiRequest.events.map((event) => event.name)).toContain('pi.ai.block');

    // Payload capture remains off by default.
    expect(aiRequest.attributes['input.value']).toBeUndefined();
    expect(aiRequest.attributes['output.value']).toBeUndefined();
    expect(aiRequest.attributes['langfuse.observation.input']).toBeUndefined();
    expect(aiRequest.attributes['langfuse.observation.output']).toBeUndefined();
    expect(JSON.stringify(aiRequest.attributes)).not.toContain('All tests passed.');
    expect(JSON.stringify(aiRequest.events)).not.toContain('All tests passed.');

    // Phoenix projection sees one LLM span under AGENT chat-turn.
    const phoenixAi = projectPhoenixSpan(aiRequest, false);
    expect(phoenixAi.attributes['openinference.span.kind']).toBe('LLM');
    expect(phoenixAi.attributes['llm.model_name']).toBe(model.id);
    expect(phoenixAi.attributes['session.id']).toBe('session-goal-e2e');

    await trigger('session_shutdown', {}, ctx);
  });

  it('produces existing traces cleanly when upstream streamSimple ignores telemetry (legacy Pi)', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'pi-telemetry-legacy-goal-'));
    cleanups.push(() => rmSync(workdir, { recursive: true, force: true }));

    const memory = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(memory)],
    });
    const exporter = new OtelRuntimeEventExporter(
      {
        enabled: true,
        endpoint: 'https://otel.example.test',
        flushAt: 20,
        flushIntervalMs: 5000,
        serviceName: 'pi-test',
        includePayloads: false,
      },
      { provider },
    );
    cleanups.push(() => {
      void exporter.close();
    });

    const otelModule = await import('../otel.js');
    vi.spyOn(otelModule, 'createTelemetryExporter').mockReturnValue(exporter);

    const faux = registerFauxProvider({ provider: 'pi-goal-legacy-faux' });
    cleanups.push(() => faux.unregister());
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          JSON.stringify({ ok: true, impossible: false, reason: 'Done on legacy Pi.' }),
        ),
    ]);
    const model = faux.getModel();

    const { pi, commands, trigger } = createMockPi();
    telemetryExtension(pi as any);
    goalExtension(pi as any, {
      model: { provider: model.provider, model: model.id },
    });

    const ctx = {
      cwd: workdir,
      hasUI: false,
      ui: { notify: vi.fn(), setStatus: vi.fn(), confirm: vi.fn() },
      sessionManager: { getSessionId: () => 'session-legacy', getEntries: () => [] },
      modelRegistry: {
        find: (p: string, id: string) =>
          p === model.provider && id === model.id ? model : undefined,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
        // Simulate older Pi where streamSimple strips/ignores options.telemetry.
        streamSimple: (m: Model<string>, c: Context, o?: SimpleStreamOptions) => {
          const { telemetry: _ignored, ...rest } = o ?? {};
          return compatStreamSimple(m, c, rest);
        },
      },
    };

    await trigger('session_start', {}, ctx);
    await commands.get('goal')!.handler('Goal completes', ctx);
    await trigger('input', { text: 'Finish work' }, ctx);
    await trigger('turn_start', { timestamp: Date.now() }, ctx);
    await trigger(
      'agent_end',
      {
        messages: [
          { role: 'user', content: 'Finish work' },
          { role: 'assistant', content: [{ type: 'text', text: 'Finished.' }] },
        ],
      },
      ctx,
    );
    await trigger('agent_settled', { aborted: false }, ctx);
    await exporter.flush();

    const spans = memory.getFinishedSpans();
    expect(spans.map((span) => span.name)).toEqual(['chat-turn']);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining('Goal achieved'), 'info');

    await trigger('session_shutdown', {}, ctx);
  });
});
