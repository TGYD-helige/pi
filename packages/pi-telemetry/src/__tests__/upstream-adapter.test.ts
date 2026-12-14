import type {
  RecordedTelemetryLink,
  RecordedTelemetrySpan,
  SpanAttributes,
  SpanStatus,
  TelemetryContext,
} from '@earendil-works/pi-telemetry';
import {
  createTelemetryAdapterConformance,
  type TelemetryAdapterFixture,
} from '@earendil-works/pi-telemetry/testing';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatTraceparent } from '../otel/telemetry-adapter.js';
import { createOtelTelemetryContext, OtelRuntimeEventExporter } from '../otel.js';
import { projectPhoenixSpan } from '../phoenix/mapping.js';

function toRecordedSpans(readableSpans: readonly ReadableSpan[]): RecordedTelemetrySpan[] {
  // Deterministic start order: OTel exports on end(), so sort by startTime and keep endSequence.
  const endSequenceBySpanId = new Map<string, number>();
  readableSpans.forEach((span, index) => {
    endSequenceBySpanId.set(span.spanContext().spanId, index + 1);
  });

  const sorted = [...readableSpans].sort((a, b) => {
    if (a.startTime[0] !== b.startTime[0]) return a.startTime[0] - b.startTime[0];
    if (a.startTime[1] !== b.startTime[1]) return a.startTime[1] - b.startTime[1];
    return (
      (endSequenceBySpanId.get(a.spanContext().spanId) ?? 0) -
      (endSequenceBySpanId.get(b.spanContext().spanId) ?? 0)
    );
  });

  const numericIdBySpanId = new Map<string, number>();
  sorted.forEach((span, index) => {
    numericIdBySpanId.set(span.spanContext().spanId, index + 1);
  });

  return sorted.map((span) => {
    const spanContext = span.spanContext();
    const id = numericIdBySpanId.get(spanContext.spanId)!;
    const rawParentSpanId = span.parentSpanContext?.spanId;
    const parentId = rawParentSpanId ? (numericIdBySpanId.get(rawParentSpanId) ?? null) : null;
    const parentContext = span.parentSpanContext
      ? { traceparent: formatTraceparent(span.parentSpanContext) }
      : null;

    const attributes: SpanAttributes = {};
    for (const [key, value] of Object.entries(span.attributes)) {
      if (key === 'error.type') continue;
      attributes[key] = value as SpanAttributes[string];
    }

    const links: RecordedTelemetryLink[] = span.links.map((link) => ({
      context: { traceparent: formatTraceparent(link.context) },
      attributes: (link.attributes ?? {}) as SpanAttributes,
    }));

    const events = span.events.map((event) => ({
      name: event.name,
      attributes: (event.attributes ?? {}) as SpanAttributes,
    }));

    const errorType =
      typeof span.attributes['error.type'] === 'string' ? span.attributes['error.type'] : undefined;
    const status: SpanStatus =
      span.status.code === SpanStatusCode.ERROR
        ? errorType || span.status.message
          ? {
              status: 'error',
              error: {
                name: errorType ?? 'Error',
                message: span.status.message ?? '',
              },
            }
          : { status: 'error' }
        : { status: 'ok' };

    return {
      id,
      parentId,
      context: { traceparent: formatTraceparent(spanContext) },
      parentContext,
      name: span.name,
      links,
      attributes,
      events,
      status,
      settled: true,
      endSequence: endSequenceBySpanId.get(spanContext.spanId)!,
    };
  });
}

describe('createOtelTelemetryContext upstream conformance', () => {
  const conformance = createTelemetryAdapterConformance(async () => {
    const memory = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(memory)],
    });
    const context = createOtelTelemetryContext({
      tracer: provider.getTracer('conformance-test'),
    }) satisfies TelemetryContext;

    return {
      context,
      ...(context.propagation ? { propagation: context.propagation } : {}),
      getSpans: async () => toRecordedSpans(memory.getFinishedSpans()),
      async [Symbol.asyncDispose]() {
        await provider.shutdown();
      },
    } satisfies TelemetryAdapterFixture;
  });

  for (const group of new Set(conformance.map((testCase) => testCase.group))) {
    describe(group, () => {
      for (const testCase of conformance.filter((candidate) => candidate.group === group)) {
        it(testCase.name, () => testCase.run());
      }
    });
  }
});

describe('OtelRuntimeEventExporter upstream TelemetrySpan integration', () => {
  const telemetryEnvKeys = [
    'PI_TELEMETRY_TRACEPARENT',
    'PI_TELEMETRY_TOOL_CONTEXTS',
    'PI_TELEMETRY_TRACE_ID',
    'PI_TELEMETRY_SESSION_ID',
    'PI_TELEMETRY_OWNER_PID',
    'PI_TELEMETRY_PARENT_TOOL_CALL_ID',
  ];

  beforeEach(() => {
    for (const key of telemetryEnvKeys) delete process.env[key];
  });

  afterEach(() => {
    for (const key of telemetryEnvKeys) delete process.env[key];
  });

  it('attaches pi.ai.request under active chat-turn with single generation, TTFT, and redaction', async () => {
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
        redactFields: ['secretToken'],
        langfuse: {
          publicKey: 'pk-lf-test-pub',
          secretKey: 'sk-lf-test-secret',
          baseUrl: 'https://langfuse.example.test',
          flushAt: 20,
          flushIntervalMs: 5000,
        },
      },
      { provider },
    );

    const traceId = 'trace-goal-eval-1';
    await exporter.publish({
      id: 'evt-1',
      traceId,
      type: 'chat_turn_started',
      sessionId: 'session-root',
      createdAt: new Date().toISOString(),
    });

    const parentSpan = exporter.getTelemetrySpan({
      sessionId: 'session-root',
      traceId,
      producer: 'pi-goal',
      operation: 'evaluate',
    });

    // Simulate upstream @earendil-works/pi-ai observeModelRequest lifecycle on the adapter.
    await parentSpan.startSpan(
      {
        name: 'pi.ai.request',
        attributes: {
          provider: 'anthropic',
          api: 'anthropic-messages',
          model: 'claude-sonnet-4-5',
          reasoning: 'low',
          'input.value': 'must be stripped when includePayloads is false',
          secretToken: 'top-secret-value',
        },
      },
      async (span) => {
        span.addEvent('pi.ai.first_chunk');
        span.addEvent('pi.ai.block', { type: 'text', index: 0, chars: 42 });
        span.setAttributes({
          stop: 'stop',
          'usage.input': 120,
          'usage.output': 35,
          'usage.cache_read': 10,
          'usage.cache_write': 0,
          'cost.total': 0.0025,
          'response.id': 'resp_sk-lf-test-secret_123',
        });
      },
    );

    await exporter.publish({
      id: 'evt-2',
      traceId,
      type: 'chat_turn_completed',
      sessionId: 'session-root',
      createdAt: new Date().toISOString(),
    });

    const spans = memory.getFinishedSpans();
    const chatTurn = spans.find((span) => span.name === 'chat-turn');
    const aiRequest = spans.find((span) => span.name === 'pi.ai.request');
    expect(chatTurn).toBeDefined();
    expect(aiRequest).toBeDefined();

    // Attached directly under chat-turn in the same trace with a single generation observation.
    expect(aiRequest!.spanContext().traceId).toBe(chatTurn!.spanContext().traceId);
    expect(aiRequest!.parentSpanContext?.spanId).toBe(chatTurn!.spanContext().spanId);
    expect(
      spans.filter((span) => span.attributes['langfuse.observation.type'] === 'generation'),
    ).toHaveLength(1);

    // Langfuse + generic OTLP generation attributes & upstream diagnostic events.
    expect(aiRequest!.attributes['langfuse.session.id']).toBe('session-root');
    expect(aiRequest!.attributes['langfuse.observation.model.name']).toBe('claude-sonnet-4-5');
    expect(aiRequest!.attributes['langfuse.observation.metadata.producer']).toBe('pi-goal');
    expect(aiRequest!.attributes['langfuse.observation.metadata.operation']).toBe('evaluate');
    expect(aiRequest!.attributes['langfuse.observation.metadata.source']).toBe('pi-ai');
    expect(aiRequest!.attributes['langfuse.observation.metadata.stopReason']).toBe('stop');
    expect(aiRequest!.attributes['langfuse.observation.completion_start_time']).toEqual(
      expect.any(String),
    );
    expect(aiRequest!.events.map((event) => event.name)).toEqual([
      'pi.ai.first_chunk',
      'pi.ai.block',
    ]);

    // Payloads remain off by default and configured secrets + redactFields are masked.
    expect(aiRequest!.attributes['input.value']).toBeUndefined();
    expect(aiRequest!.attributes['output.value']).toBeUndefined();
    expect(aiRequest!.attributes['langfuse.observation.input']).toBeUndefined();
    expect(aiRequest!.attributes['langfuse.observation.output']).toBeUndefined();
    expect(aiRequest!.attributes.secretToken).toBe('[redacted]');
    expect(aiRequest!.attributes['response.id']).toBe('resp_[redacted]_123');
    expect(aiRequest!.attributes['langfuse.observation.metadata.responseId']).toBe(
      'resp_[redacted]_123',
    );

    // Phoenix projection maps the single span cleanly to OpenInference LLM with tokens/cost/TTFT.
    const phoenixSpan = projectPhoenixSpan(aiRequest!, false);
    expect(phoenixSpan.attributes['openinference.span.kind']).toBe('LLM');
    expect(phoenixSpan.attributes['llm.model_name']).toBe('claude-sonnet-4-5');
    expect(phoenixSpan.attributes['llm.provider']).toBe('anthropic');
    expect(phoenixSpan.attributes['llm.token_count.prompt']).toBe(130);
    expect(phoenixSpan.attributes['llm.token_count.completion']).toBe(35);
    expect(phoenixSpan.attributes['llm.token_count.prompt_details.cache_read']).toBe(10);
    expect(phoenixSpan.attributes['llm.cost.total']).toBe(0.0025);
    expect(phoenixSpan.attributes['session.id']).toBe('session-root');
    expect(phoenixSpan.events.some((event) => event.name === 'first_token')).toBe(true);

    await exporter.close();
  });

  it('masks secrets in upstream provider_error status messages and marks zero-cost models unknown', async () => {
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
        headers: { Authorization: 'Bearer super-secret-header-token' },
      },
      { provider },
    );

    const parentSpan = exporter.getTelemetrySpan({
      sessionId: 'session-err',
      traceId: 'trace-err-1',
    });

    await parentSpan.startSpan(
      {
        name: 'pi.ai.request',
        attributes: {
          provider: 'openai',
          api: 'openai-responses',
          model: 'custom-unpriced-model',
        },
      },
      async (span) => {
        span.setAttributes({
          stop: 'error',
          'usage.input': 10,
          'usage.output': 0,
          'cost.total': 0,
        });
        span.setStatus({
          status: 'error',
          error: {
            name: 'provider_error',
            message: 'Upstream failed with Bearer super-secret-header-token',
          },
        });
      },
    );

    const aiRequest = memory.getFinishedSpans().find((span) => span.name === 'pi.ai.request');
    expect(aiRequest).toBeDefined();
    expect(aiRequest!.parentSpanContext).toBeUndefined();
    expect(aiRequest!.status.code).toBe(SpanStatusCode.ERROR);
    expect(aiRequest!.status.message).toBe('Upstream failed with [redacted]');
    expect(aiRequest!.attributes['langfuse.observation.level']).toBe('ERROR');
    expect(aiRequest!.attributes['langfuse.observation.cost_details']).toBeUndefined();
    const usage = JSON.parse(String(aiRequest!.attributes.usage));
    expect(usage.costSource).toBe('unknown');

    await exporter.close();
  });

  it('keeps redactFields from corrupting usage/routing keys, bounds arrays, protects generation type, and keeps pi.ai.poll as span', async () => {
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
        includePayloads: true,
        maxAttributeBytes: 256,
        previewBytes: 128,
        redactFields: ['input', 'output', 'sessionId', 'provider', 'secretCustom'],
      },
      { provider },
    );

    await exporter.publish({
      id: 'sub-1',
      traceId: 'trace-sub-1',
      type: 'subagent_started',
      sessionId: 'child-sess-1',
      childSessionId: 'child-sess-1',
      createdAt: new Date().toISOString(),
    });
    await exporter.publish({
      id: 'tool-1',
      traceId: 'trace-sub-1',
      sessionId: 'child-sess-1',
      conversationId: 'child-sess-1',
      toolCallId: 'call-42',
      toolName: 'search',
      status: 'started',
      createdAt: new Date().toISOString(),
    });

    // 1. Subagent parent lookup works even without parentSessionId.
    const subagentSpan = exporter.getTelemetrySpan({
      sessionId: 'child-sess-1',
      traceId: 'trace-sub-1',
    });
    await subagentSpan.startSpan(
      {
        name: 'pi.ai.request',
        attributes: {
          provider: 'openai',
          api: 'openai-responses',
          model: 'gpt-5',
          secretCustom: 'hide-me',
          longStrings: ['a'.repeat(400), 'b'.repeat(400), 'c'.repeat(400)],
          numericList: [1, 2, 3],
          boolList: [true, false],
          'langfuse.observation.type': 'span', // must not overwrite enrichment
        },
      },
      async (span) => {
        span.setAttributes({
          stop: 'stop',
          'usage.input': 44,
          'usage.output': 12,
          'cost.total': 0.001,
          'langfuse.observation.type': 'span', // update must also not downgrade generation
        });
      },
    );

    // 2. Tool parent lookup + pi.ai.poll stays a non-generation span.
    const toolSpan = exporter.getTelemetrySpan({
      sessionId: 'child-sess-1',
      parentToolCallId: 'call-42',
      traceId: 'trace-sub-1',
    });
    await toolSpan.startSpan(
      {
        name: 'pi.ai.poll',
        attributes: { provider: 'openai', api: 'openai-responses', model: 'gpt-5' },
      },
      async (span) => {
        span.setAttributes({ stop: 'pending' });
      },
    );

    await exporter.publish({
      id: 'tool-2',
      traceId: 'trace-sub-1',
      sessionId: 'child-sess-1',
      conversationId: 'child-sess-1',
      toolCallId: 'call-42',
      toolName: 'search',
      status: 'completed',
      createdAt: new Date().toISOString(),
    });
    await exporter.publish({
      id: 'sub-2',
      traceId: 'trace-sub-1',
      type: 'subagent_completed',
      sessionId: 'child-sess-1',
      childSessionId: 'child-sess-1',
      createdAt: new Date().toISOString(),
    });

    const spans = memory.getFinishedSpans();
    const subSpan = spans.find((span) => span.name.startsWith('subagent'));
    const toolOtelSpan = spans.find((span) => span.name.startsWith('search'));
    const aiRequest = spans.find((span) => span.name === 'pi.ai.request');
    const aiPoll = spans.find((span) => span.name === 'pi.ai.poll');

    expect(aiRequest!.parentSpanContext?.spanId).toBe(subSpan!.spanContext().spanId);
    expect(aiPoll!.parentSpanContext?.spanId).toBe(toolOtelSpan!.spanContext().spanId);

    // Only pi.ai.request is a generation; pi.ai.poll stays a span.
    expect(aiRequest!.attributes['langfuse.observation.type']).toBe('generation');
    expect(aiPoll!.attributes['langfuse.observation.type']).toBe('span');

    // redactFields must not corrupt usage/sessionId/provider/model.parameters.
    expect(aiRequest!.attributes.sessionId).toBe('child-sess-1');
    expect(aiRequest!.attributes.provider).toBe('openai');
    expect(aiRequest!.attributes.secretCustom).toBe('[redacted]');
    expect(JSON.parse(String(aiRequest!.attributes.usage))).toMatchObject({
      input: 44,
      output: 12,
      totalTokens: 56,
    });
    expect(
      JSON.parse(String(aiRequest!.attributes['langfuse.observation.usage_details'])),
    ).toMatchObject({ input: 44, output: 12 });

    // Array attributes bounded by total byte budget and type-preserved.
    const longStrings = aiRequest!.attributes.longStrings as string[];
    expect(Array.isArray(longStrings)).toBe(true);
    const totalStringBytes = longStrings.reduce(
      (sum, item) => sum + Buffer.byteLength(item, 'utf8'),
      0,
    );
    expect(totalStringBytes).toBeLessThanOrEqual(256);
    expect(aiRequest!.attributes.numericList).toEqual([1, 2, 3]);
    expect(aiRequest!.attributes.boolList).toEqual([true, false]);

    await exporter.close();
  });

  it('applies redactFields to requestContext.metadata when includePayloads is enabled without redactEvent', async () => {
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
        includePayloads: true,
        redactFields: ['apiToken', 'email'],
      },
      { provider },
    );
    exporter.setContext({
      metadata: {
        apiToken: 'tok-123',
        user: { email: 'alice@example.test', role: 'admin' },
        safeNote: 'keep-me',
      },
    });

    const telemetrySpan = exporter.getTelemetrySpan({ sessionId: 'meta-redact-sess' });
    telemetrySpan.startSpan({ name: 'pi.ai.request', attributes: { provider: 'openai' } }, () => {
      // no-op
    });

    const aiRequest = memory.getFinishedSpans().find((span) => span.name === 'pi.ai.request');
    expect(aiRequest).toBeDefined();
    expect(aiRequest!.attributes['langfuse.trace.metadata.apiToken']).toBe('[redacted]');
    expect(aiRequest!.attributes['langfuse.observation.metadata.apiToken']).toBe('[redacted]');
    expect(aiRequest!.attributes['langfuse.trace.metadata.safeNote']).toBe('keep-me');
    const traceUser = JSON.parse(String(aiRequest!.attributes['langfuse.trace.metadata.user']));
    expect(traceUser).toEqual({ email: '[redacted]', role: 'admin' });
    const obsUser = JSON.parse(String(aiRequest!.attributes['langfuse.observation.metadata.user']));
    expect(obsUser).toEqual({ email: '[redacted]', role: 'admin' });

    await exporter.close();
  });

  it('returns an inert span when redactEvent is configured, snapshots requestContext, clears stale trace seeds, and survives onSpanEnd errors', async () => {
    // 1. redactEvent drop/redaction policies are never bypassed by upstream spans.
    const dropMemory = new InMemorySpanExporter();
    const dropProvider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(dropMemory)],
    });
    const dropExporter = new OtelRuntimeEventExporter(
      {
        enabled: true,
        endpoint: 'https://otel.example.test',
        flushAt: 20,
        flushIntervalMs: 5000,
        redactEvent: () => undefined,
      },
      { provider: dropProvider },
    );
    const noopHandle = dropExporter.getTelemetrySpan({ sessionId: 'drop-sess' });
    const callbackResult = await noopHandle.startSpan(
      { name: 'pi.ai.request', attributes: { provider: 'openai', model: 'gpt-5' } },
      () => 'callback-ok',
    );
    expect(callbackResult).toBe('callback-ok');
    expect(dropMemory.getFinishedSpans()).toHaveLength(0);
    await dropExporter.close();

    // 2. Snapshot requestContext at lookup time & clear leftover nextTraceId on unseeded standalone roots.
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
        includePayloads: true,
      },
      { provider },
    );

    await exporter.publish({
      id: 'turn-seed-1',
      traceId: 'trace-turn-a',
      sessionId: 'sess-a',
      conversationId: 'sess-a',
      type: 'chat_turn_started',
      createdAt: new Date().toISOString(),
    });
    await exporter.publish({
      id: 'tool-seed-1',
      traceId: 'trace-turn-a',
      sessionId: 'sess-a',
      conversationId: 'sess-a',
      toolCallId: 'tool-a',
      toolName: 'bash',
      status: 'started',
      createdAt: new Date().toISOString(),
    });
    await exporter.publish({
      id: 'tool-seed-2',
      traceId: 'trace-turn-a',
      sessionId: 'sess-a',
      conversationId: 'sess-a',
      toolCallId: 'tool-a',
      toolName: 'bash',
      status: 'completed',
      createdAt: new Date().toISOString(),
    });
    await exporter.publish({
      id: 'turn-seed-2',
      traceId: 'trace-turn-a',
      sessionId: 'sess-a',
      conversationId: 'sess-a',
      type: 'chat_turn_completed',
      createdAt: new Date().toISOString(),
    });

    // Restore correlation env as extension.ts does at turn end; tool start left nextTraceId seeded.
    delete process.env.PI_TELEMETRY_TRACEPARENT;
    const idGen = (exporter as unknown as { idGenerator: { nextTraceId?: string } }).idGenerator;
    expect(idGen.nextTraceId).toBeDefined();

    exporter.setContext({
      userId: 'user-a',
      traceName: 'trace-a',
      tags: ['tag-a'],
      metadata: { origin: 'req-a' },
    });
    const standaloneHandle = exporter.getTelemetrySpan({ sessionId: 'standalone-sess' });
    exporter.setContext({
      userId: 'user-b',
      traceName: 'trace-b',
      tags: ['tag-b'],
      metadata: { origin: 'req-b' },
    });
    await standaloneHandle.startSpan(
      { name: 'pi.ai.request', attributes: { provider: 'openai' } },
      () => {},
    );
    expect(idGen.nextTraceId).toBeUndefined();

    const finished = memory.getFinishedSpans();
    const turnASpan = finished.find((s) => s.name === 'chat-turn');
    const standaloneSpan = finished.find((s) => s.name === 'pi.ai.request');
    expect(turnASpan).toBeDefined();
    expect(standaloneSpan).toBeDefined();
    expect(standaloneSpan!.spanContext().traceId).not.toBe(turnASpan!.spanContext().traceId);
    expect(standaloneSpan!.attributes['user.id']).toBe('user-a');
    expect(standaloneSpan!.attributes['langfuse.trace.name']).toBe('trace-a');
    expect(standaloneSpan!.attributes['langfuse.trace.metadata.origin']).toBe('req-a');
    await exporter.close();

    // 3. Throwing onSpanEnd hook still ends the OTel span and preserves callback result/rejection.
    const hookMemory = new InMemorySpanExporter();
    const hookProvider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(hookMemory)],
    });
    const ctx = createOtelTelemetryContext({
      tracer: hookProvider.getTracer('test'),
      hooks: {
        onSpanEnd: () => {
          throw new Error('enrichment boom');
        },
      },
    });
    expect(await ctx.startSpan({ name: 'ok.op' }, () => 42)).toBe(42);
    await expect(
      ctx.startSpan({ name: 'err.op' }, () => {
        throw new Error('original failure');
      }),
    ).rejects.toThrow('original failure');
    expect(hookMemory.getFinishedSpans().map((s) => s.name)).toEqual(['ok.op', 'err.op']);
    await hookProvider.shutdown();
  });
});
