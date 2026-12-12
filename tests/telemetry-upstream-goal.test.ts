import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import goalExtension from '../packages/pi-goal/src/extension.js';
import {
  BasicTracerProvider,
  type Context,
  compatStreamSimple,
  createModels,
  createProvider,
  fauxAssistantMessage,
  InMemorySpanExporter,
  type Model,
  registerFauxProvider,
  SimpleSpanProcessor,
  type SimpleStreamOptions,
} from '../packages/pi-telemetry/src/__tests__/upstream-goal-fixture.js';
import telemetryExtension from '../packages/pi-telemetry/src/extension.js';
import { OtelRuntimeEventExporter } from '../packages/pi-telemetry/src/otel.js';
import { projectPhoenixSpan } from '../packages/pi-telemetry/src/phoenix/mapping.js';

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
  const asyncCleanups: Array<() => Promise<void> | void> = [];
  let isolatedHome = '';

  beforeEach(() => {
    isolatedHome = mkdtempSync(join(tmpdir(), 'pi-telemetry-goal-home-'));
    asyncCleanups.push(() => rmSync(isolatedHome, { recursive: true, force: true }));
    vi.stubEnv('HOME', isolatedHome);
    vi.stubEnv('PI_AGENT_HOME', join(isolatedHome, '.pi', 'agent'));
    vi.stubEnv('PI_CODING_AGENT_DIR', join(isolatedHome, '.pi', 'agent'));
    for (const key of [
      'PI_TELEMETRY_TRACE_ID',
      'PI_TELEMETRY_SESSION_ID',
      'PI_TELEMETRY_OWNER_PID',
      'PI_TELEMETRY_TRACEPARENT',
      'PI_TELEMETRY_TOOL_CONTEXTS',
      'PI_TELEMETRY_PARENT_TOOL_CALL_ID',
      'PI_TELEMETRY_TASK_RUN_ID',
    ]) {
      vi.stubEnv(key, '');
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const cleanup of asyncCleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  it.each([
    'models-observed',
    'runtime-unobserved',
  ] as const)(
    'attaches a single pi.ai.request child span under chat-turn (%s) with payloads off',
    async (dispatchMode) => {
      const workdir = mkdtempSync(join(tmpdir(), 'pi-telemetry-upstream-goal-'));
      asyncCleanups.push(() => rmSync(workdir, { recursive: true, force: true }));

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
      asyncCleanups.push(() => exporter.close());

      const otelModule = await import('../packages/pi-telemetry/src/otel.js');
      vi.spyOn(otelModule, 'createTelemetryExporter').mockReturnValue(exporter);

      const faux = registerFauxProvider({ provider: `pi-goal-telemetry-${dispatchMode}` });
      asyncCleanups.push(() => faux.unregister());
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
        model: { provider: model.provider, id: model.id, cost: {} },
        ui: {
          notify: vi.fn(),
          setStatus: vi.fn(),
          confirm: vi.fn(),
        },
        sessionManager: {
          getSessionId: () => `session-goal-${dispatchMode}`,
          getEntries: () => [],
        },
        modelRegistry: {
          find: (p: string, id: string) => models.getModel(p, id),
          getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
          // `models-observed` mirrors pi-ai Models.streamSimple (emits pi.ai.request itself);
          // `runtime-unobserved` mirrors Pi 1.8.0 ModelRuntime.streamSimple (observer=undefined).
          streamSimple: (m: Model<string>, c: Context, o?: SimpleStreamOptions) =>
            dispatchMode === 'models-observed'
              ? models.streamSimple(m, c, o)
              : compatStreamSimple(m, c, o),
        },
      };

      await trigger('session_start', {}, ctx);
      await commands.get('goal')!.handler('All unit tests pass', ctx);

      await trigger('input', { text: 'Please run the unit tests and verify.' }, ctx);
      await trigger('turn_start', { timestamp: Date.now() }, ctx);
      // Simulate the main agent generation inside the same turn.
      await trigger('before_provider_request', { payload: { messages: [] } }, ctx);
      await trigger(
        'message_end',
        {
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'All unit tests passed.' }],
            usage: { input: 20, output: 10 },
            stopReason: 'stop',
          },
        },
        ctx,
      );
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
      const mainGeneration = spans.find((span) => span.name.startsWith('llm-generation'));
      const aiRequests = spans.filter((span) => span.name === 'pi.ai.request');
      const generations = spans.filter(
        (span) => span.attributes['langfuse.observation.type'] === 'generation',
      );

      expect(chatTurn).toBeDefined();
      expect(mainGeneration).toBeDefined();
      // Exactly 1 upstream pi.ai.request child span (plus the 1 main-agent llm-generation).
      expect(aiRequests).toHaveLength(1);
      expect(generations).toHaveLength(2);

      const aiRequest = aiRequests[0]!;
      expect(aiRequest.spanContext().traceId).toBe(chatTurn!.spanContext().traceId);
      expect(aiRequest.parentSpanContext?.spanId).toBe(chatTurn!.spanContext().spanId);
      expect(aiRequest.attributes['langfuse.session.id']).toBe(`session-goal-${dispatchMode}`);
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

      // Phoenix projection sees one LLM span for the upstream request under chat-turn.
      const phoenixAi = projectPhoenixSpan(aiRequest, false);
      expect(phoenixAi.attributes['openinference.span.kind']).toBe('LLM');
      expect(phoenixAi.attributes['llm.model_name']).toBe(model.id);
      expect(phoenixAi.attributes['session.id']).toBe(`session-goal-${dispatchMode}`);

      await trigger('session_shutdown', {}, ctx);
    },
  );

  it('produces existing traces cleanly when pi-telemetry predates span-context and on compat fallback', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'pi-telemetry-legacy-goal-'));
    asyncCleanups.push(() => rmSync(workdir, { recursive: true, force: true }));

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
    asyncCleanups.push(() => exporter.close());

    const otelModule = await import('../packages/pi-telemetry/src/otel.js');
    vi.spyOn(otelModule, 'createTelemetryExporter').mockReturnValue(exporter);

    const faux = registerFauxProvider({ provider: 'pi-goal-legacy-compat-faux' });
    asyncCleanups.push(() => faux.unregister());
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          JSON.stringify({ ok: true, impossible: false, reason: 'Done on legacy Pi.' }),
        ),
    ]);
    const model = faux.getModel();

    const { pi, commands, trigger } = createMockPi();
    // Simulate older pi-telemetry that does not listen to pi-telemetry:span-context.
    const legacyEvents = {
      on(channel: string, listener: (value: unknown) => void) {
        if (channel === 'pi-telemetry:span-context') return () => {};
        return pi.events.on(channel, listener);
      },
      emit: pi.events.emit.bind(pi.events),
    };
    telemetryExtension({ ...pi, events: legacyEvents } as any);
    goalExtension(pi as any, {
      model: { provider: model.provider, model: model.id },
    });

    const ctx = {
      cwd: workdir,
      hasUI: false,
      model: { provider: model.provider, id: model.id, cost: {} },
      ui: { notify: vi.fn(), setStatus: vi.fn(), confirm: vi.fn() },
      sessionManager: { getSessionId: () => 'session-legacy', getEntries: () => [] },
      // Omit streamSimple to exercise the pre-0.86 compat fallback path too.
      modelRegistry: {
        find: (p: string, id: string) => (p === model.provider && id === model.id ? model : undefined),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
      },
    };

    await trigger('session_start', {}, ctx);
    await commands.get('goal')!.handler('Goal completes', ctx);
    await trigger('input', { text: 'Finish work' }, ctx);
    await trigger('turn_start', { timestamp: Date.now() }, ctx);
    await trigger('before_provider_request', { payload: { messages: [] } }, ctx);
    await trigger(
      'message_end',
      {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Finished.' }],
          usage: { input: 10, output: 5 },
          stopReason: 'stop',
        },
      },
      ctx,
    );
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
    expect(spans.filter((span) => span.name === 'pi.ai.request')).toHaveLength(0);
    expect(spans.find((span) => span.name === 'chat-turn')).toBeDefined();
    expect(spans.find((span) => span.name.startsWith('llm-generation'))).toBeDefined();
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining('Goal achieved'), 'info');

    await trigger('session_shutdown', {}, ctx);
  });
});
