import { randomUUID } from 'node:crypto';
import type {
  FeatureContext,
  FeatureHost,
  JsonObject,
  JsonValue,
  RuntimeLlmUsage,
  RuntimeModelConfig,
} from '@amaster.ai/pi-shared';
import { modelParameters } from '@amaster.ai/pi-shared';
import { isProjectTrusted } from '@amaster.ai/pi-shared/settings';
import type {
  RuntimeEventExporter,
  RuntimeTelemetryEvent,
  TelemetryAuxiliaryEvent,
  TelemetryRequestContext,
} from './api.js';
import { loadConfigFromFile, resolveConfig } from './config.js';
import { NoopRuntimeEventExporter } from './exporters.js';
import {
  captureProviderHeaders,
  displayContent,
  displayMessage,
  hasFirstToken,
  providerDisplayInput,
  serializeTelemetryValue,
  toTelemetryValue,
} from './observations.js';
import { createTelemetryExporter } from './otel.js';

const MAX_STREAM_CAPTURE_BYTES = 1_000_000;

/** Host runtime values injected by the Pi-facing entry (`index.ts`). */
export type TelemetryExtensionRuntime = {
  version: string;
  convertToLlm(messages: unknown[]): unknown[];
};

function modelConfigFromCtx(ctx: FeatureContext): RuntimeModelConfig {
  const model = ctx.model;
  if (!model) {
    return { provider: 'unknown', model: 'unknown' };
  }
  return {
    provider: (model.provider as string) ?? 'unknown',
    model: model.id ?? model.name ?? 'unknown',
    ...(ctx.thinkingLevel ? { thinkingLevel: ctx.thinkingLevel } : {}),
  };
}

function extractOutput(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const msg = message as Record<string, unknown>;
  if (msg.role !== 'assistant') return undefined;
  if (typeof msg.content === 'string') return msg.content;
  if (!Array.isArray(msg.content)) return undefined;
  const texts: string[] = [];
  for (const block of msg.content) {
    if (
      block &&
      typeof block === 'object' &&
      'type' in block &&
      block.type === 'text' &&
      'text' in block
    ) {
      texts.push(String(block.text));
    }
  }
  return texts.length > 0 ? texts.join('\n') : undefined;
}

function extractLastOutput(messages: readonly unknown[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const output = extractOutput(messages[index]);
    if (output !== undefined) return output;
  }
  return undefined;
}

function messageFailure(message: unknown): { error?: string; outcome?: string } {
  if (!message || typeof message !== 'object') return {};
  const msg = message as Record<string, unknown>;
  if (msg.stopReason !== 'error' && msg.stopReason !== 'aborted') return {};
  return {
    error:
      typeof msg.errorMessage === 'string' && msg.errorMessage
        ? msg.errorMessage
        : msg.stopReason === 'aborted'
          ? 'Generation cancelled'
          : 'Generation failed',
    outcome: msg.stopReason,
  };
}

function simplifyContent(content: unknown): JsonValue | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) return content as JsonValue | undefined;
  const allText = content.every(
    (b: unknown) =>
      b && typeof b === 'object' && 'type' in b && (b as Record<string, unknown>).type === 'text',
  );
  if (allText) {
    const texts = content.map((b: unknown) => String((b as Record<string, unknown>).text));
    return texts.join('\n');
  }
  return content as JsonValue;
}

function toolEventDetails(
  result: unknown,
  isError: boolean,
  capturePayloads: boolean,
): { details?: JsonObject; error?: string } {
  const rawDetails =
    result && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, unknown>).details
      : undefined;
  const details = sanitizeToolDetails(rawDetails);
  const output = summarizeToolResultOutput(result, rawDetails);
  if (output !== undefined && details.output === undefined) {
    details.output = output;
  }
  if (isError) {
    const error = typeof details.output === 'string' ? details.output : 'Tool execution failed';
    // Older Pi versions only expose the formatted text. The Cause line can contain raw provider output.
    if (!capturePayloads && /^\[[a-z0-9_]+\] [^\r\n]+\nCause(?: \(|:)/i.test(error)) {
      return { error: error.slice(0, error.indexOf('\n')) };
    }
    return { error };
  }
  return Object.keys(details).length > 0 ? { details } : {};
}

function sanitizeToolDetails(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const sanitized: JsonObject = {};
  for (const [key, raw] of Object.entries(value)) {
    if (key === 'fullOutput' || key === 'fullOutputMimeType') {
      continue;
    }
    sanitized[key] = toTelemetryValue(raw);
  }
  return sanitized;
}

function summarizeToolResultOutput(result: unknown, details: unknown): JsonValue | undefined {
  if (result === undefined || shouldSuppressToolOutput(details)) {
    return undefined;
  }
  if (typeof result === 'string') {
    return result;
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return toTelemetryValue(result);
  }
  const resultRecord = result as Record<string, unknown>;
  if (resultRecord.output !== undefined) {
    return toTelemetryValue(resultRecord.output);
  }
  const text = textContentFromToolResult(resultRecord);
  if (text) {
    return text;
  }
  return resultRecord.content !== undefined ? toTelemetryValue(resultRecord.content) : undefined;
}

function textContentFromToolResult(result: Record<string, unknown>): string | undefined {
  if (!Array.isArray(result.content)) {
    return undefined;
  }
  const text = result.content
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    .map((item) => {
      const record = item as Record<string, unknown>;
      return typeof record.text === 'string' ? record.text : undefined;
    })
    .filter(Boolean)
    .join('\n');
  return text || undefined;
}

function shouldSuppressToolOutput(details: unknown): boolean {
  return Boolean(
    details &&
      typeof details === 'object' &&
      !Array.isArray(details) &&
      (details as Record<string, unknown>).outputSuppressed === true,
  );
}

function mapUsage(usage: Record<string, unknown>, modelPricingKnown?: boolean): RuntimeLlmUsage {
  const result: RuntimeLlmUsage = {};
  if (typeof usage.input === 'number') result.input = usage.input;
  if (typeof usage.output === 'number') result.output = usage.output;
  if (typeof usage.cacheRead === 'number') result.cacheRead = usage.cacheRead;
  if (typeof usage.cacheWrite === 'number') result.cacheWrite = usage.cacheWrite;
  if (typeof usage.cacheWrite1h === 'number') result.cacheWrite1h = usage.cacheWrite1h;
  if (typeof usage.reasoning === 'number') result.reasoning = usage.reasoning;
  if (typeof usage.totalTokens === 'number') result.totalTokens = usage.totalTokens;
  if (usage.cost && typeof usage.cost === 'object' && !Array.isArray(usage.cost)) {
    const cost: NonNullable<RuntimeLlmUsage['cost']> = {};
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const) {
      const value = (usage.cost as Record<string, unknown>)[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) cost[key] = value;
    }
    if (Object.keys(cost).length) result.cost = cost;
  }
  if (
    usage.costSource === 'unknown' ||
    usage.costSource === 'provided' ||
    usage.costSource === 'model-pricing'
  ) {
    result.costSource = usage.costSource;
  } else if (
    !result.cost ||
    (modelPricingKnown === false && Object.values(result.cost).every((value) => value === 0))
  ) {
    result.costSource = 'unknown';
  } else if (modelPricingKnown === true) {
    result.costSource = 'model-pricing';
  }
  return result;
}

function hasModelPricing(ctx: FeatureContext): boolean {
  return Object.values(ctx.model?.cost ?? {}).some(
    (rate) => typeof rate === 'number' && Number.isFinite(rate) && rate > 0,
  );
}

function nonEmptyEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function subagentLifecycleDetails(input: {
  agent?: string | undefined;
  input?: JsonValue | undefined;
  output?: string | undefined;
}): JsonObject | undefined {
  const details: JsonObject = {};
  if (input.agent !== undefined) {
    details.agent = input.agent;
  }
  if (input.input !== undefined) {
    details.input = input.input;
  }
  if (input.output !== undefined) {
    details.output = input.output;
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

export function registerFeature(host: FeatureHost, runtime?: TelemetryExtensionRuntime): void {
  const correlationKeys = [
    'PI_TELEMETRY_TRACE_ID',
    'PI_TELEMETRY_SESSION_ID',
    'PI_TELEMETRY_OWNER_PID',
    'PI_TELEMETRY_TRACEPARENT',
    'PI_TELEMETRY_TOOL_CONTEXTS',
    'PI_TELEMETRY_PARENT_TOOL_CALL_ID',
  ];
  const inheritedEnvironment = new Map(
    correlationKeys.map((key) => [key, host.correlationEnvironment[key]]),
  );
  function restoreCorrelation(): void {
    for (const [key, value] of inheritedEnvironment) {
      if (value === undefined) delete host.correlationEnvironment[key];
      else host.correlationEnvironment[key] = value;
    }
  }
  const inheritedTraceId = host.correlationEnvironment.PI_TELEMETRY_TRACE_ID;
  const inheritedSessionId = host.correlationEnvironment.PI_TELEMETRY_SESSION_ID;
  const ownerPid = host.correlationEnvironment.PI_TELEMETRY_OWNER_PID;
  const subagentAgent =
    nonEmptyEnv('PI_SUBAGENT_CHILD_AGENT') ??
    nonEmptyEnv('PI_TELEMETRY_SUBAGENT_NAME') ??
    nonEmptyEnv('PI_TELEMETRY_SUBAGENT_AGENT');
  const inheritedParentToolCallId = nonEmptyEnv('PI_TELEMETRY_PARENT_TOOL_CALL_ID');
  const taskRunId = nonEmptyEnv('PI_TELEMETRY_TASK_RUN_ID');
  const runtimeCorrelation = taskRunId ? { taskRunId } : {};
  const isSubagent = Boolean(inheritedTraceId && ownerPid && ownerPid !== String(process.pid));
  let presetRootTraceId = isSubagent ? undefined : inheritedTraceId;

  let exporter: RuntimeEventExporter = new NoopRuntimeEventExporter();
  let pendingFlush: Promise<void> | undefined;
  let localSessionId: string = randomUUID();
  let sessionId = isSubagent && inheritedSessionId ? inheritedSessionId : localSessionId;
  const parentSessionId = isSubagent ? inheritedSessionId : undefined;
  let currentTraceId: string | undefined = isSubagent ? inheritedTraceId : undefined;
  let traceStartTime: number | undefined;
  let tracePublished = false;
  let llmGenerationCounter = 0;
  let auxiliaryCounter = 0;
  let pendingInput: string | undefined;
  let pendingImages: unknown[] = [];
  let systemPrompt: string | undefined;
  let contextHistory: JsonObject[] | undefined;
  let hasFullContext = false;
  let enabled = false;
  let capturePayloads = false;
  let includeLlmStream = false;
  let mediaEnabled = false;
  let lastModelConfig: RuntimeModelConfig = { provider: 'unknown', model: 'unknown' };
  let streamInput: JsonValue | undefined;
  let streamStartedAt: number | undefined;
  let completionStartTime: string | undefined;
  let requestParameters: JsonObject = {};
  let providerHeaders: Pick<RuntimeTelemetryEvent, 'requestHeaders' | 'responseHeaders'> = {};
  let pendingRequestHeaders: Record<string, string> | undefined;
  let modelPricingKnown = false;
  let generationOpen = false;
  let boundaryFailure: { error?: string; outcome?: string } = {};
  let streamEvents: JsonValue[] = [];
  let streamBytes = 0;
  let streamTruncated = false;
  let hasProviderFrames = false;
  let finalMessages: readonly unknown[] = [];
  let promptNumber = 0;
  let activePromptNumber = 0;
  let inputNumbered = false;
  let compactionStartedAt: number | undefined;
  let branchSummaryStartedAt: number | undefined;
  const toolStarts = new Map<string, { startedAt: number; toolName: string }>();
  let supportsSettlement = false;
  let pendingContext: TelemetryRequestContext | undefined;
  const subscriptions: Array<() => void> = [];
  const auxiliaryTraces = new Map<string, { traceId: string; observationName: string }>();
  const observedAuxiliary = new Set<string>();
  let convertMessages: TelemetryExtensionRuntime['convertToLlm'] | undefined;
  let warnedMissingRuntime = false;

  function observationLineage(traceId: string) {
    return {
      traceId,
      ...runtimeCorrelation,
      sessionId: localSessionId,
      conversationId: localSessionId,
      ...(isSubagent
        ? { ...(parentSessionId ? { parentSessionId } : {}), childSessionId: localSessionId }
        : {}),
    };
  }

  function flushInBackground(ctx: FeatureContext): void {
    if (pendingFlush) return;
    // One in-flight flush drains the current queue. Later spans are covered by
    // the next settlement or by close(), which always performs final delivery.
    const targetExporter = exporter;
    const targetSessionId = sessionId;
    const tracked = Promise.resolve()
      .then(() => targetExporter.flush?.())
      .catch(() => {
        console.error('[pi-telemetry] export flush failed');
      })
      .finally(() => {
        if (pendingFlush === tracked) pendingFlush = undefined;
        if (exporter === targetExporter && sessionId === targetSessionId) showStatus(ctx);
      });
    pendingFlush = tracked;
  }

  function showStatus(ctx: FeatureContext): void {
    try {
      if (!ctx.hasUI) return;
      const status = exporter.getStatus?.();
      ctx.ui.setStatus?.('telemetry', `telemetry: ${status?.state ?? 'enabled'}`);
    } catch (error) {
      // A background flush may finish after Pi has invalidated this exact ctx.
      if (
        !(
          error instanceof Error &&
          error.message.startsWith(
            'This extension ctx is stale after session replacement or reload.',
          )
        )
      ) {
        throw error;
      }
    }
  }

  host.command('telemetry', {
    description: 'Inspect telemetry status or flush pending spans: /telemetry [status|flush]',
    async handler(args, ctx) {
      const action = args.trim() || 'status';
      if (action !== 'status' && action !== 'flush') {
        if (ctx.hasUI || host.commandsAsTools)
          ctx.ui.notify('Usage: /telemetry [status|flush]', host.commandFailureLevel);
        return;
      }
      if (action === 'flush') await exporter.flush?.();
      const status = exporter.getStatus?.();
      showStatus(ctx);
      if (ctx.hasUI || host.commandsAsTools)
        ctx.ui.notify(
          action === 'flush' && status?.error
            ? status.error
            : action === 'flush'
              ? 'Telemetry flush finished; backend delivery is not confirmed'
              : `Telemetry: ${status?.state ?? 'enabled'}; session: ${sessionId}`,
          action === 'flush' && status?.error ? 'error' : 'info',
        );
    },
  });

  host.listen('session_start', async (_event, ctx) => {
    localSessionId = ctx.sessionManager?.getSessionId() ?? randomUUID();
    sessionId = isSubagent && inheritedSessionId ? inheritedSessionId : localSessionId;
    currentTraceId = isSubagent ? inheritedTraceId : undefined;
    tracePublished = false;
    traceStartTime = undefined;
    finalMessages = [];
    pendingInput = undefined;
    pendingImages = [];
    contextHistory = undefined;
    hasFullContext = false;
    systemPrompt = undefined;
    promptNumber = 0;
    inputNumbered = false;
    generationOpen = false;
    boundaryFailure = {};
    toolStarts.clear();
    const config = resolveConfig(
      loadConfigFromFile({
        cwd: ctx.cwd,
        projectTrusted: isProjectTrusted(ctx),
      }),
    );
    // One exporter/provider even when both Langfuse and a generic OTLP
    // endpoint are configured: two providers would mint different span ids for
    // the same logical span and cross-wire PI_TELEMETRY_TRACEPARENT.
    exporter = createTelemetryExporter(config);
    enabled = exporter.getStatus?.().enabled !== false;
    capturePayloads = enabled && config.includePayloads === true;
    includeLlmStream = config.includeLlmStream === true;
    host.setPayloadCapture?.(capturePayloads);
    mediaEnabled = config.includePayloads === true && config.mediaUploadEnabled === true;
    streamInput = undefined;
    streamStartedAt = undefined;
    streamEvents = [];
    streamBytes = 0;
    streamTruncated = false;
    hasProviderFrames = false;
    completionStartTime = undefined;
    providerHeaders = {};
    pendingRequestHeaders = undefined;
    compactionStartedAt = undefined;
    branchSummaryStartedAt = undefined;
    supportsSettlement = false;
    convertMessages = undefined;
    showStatus(ctx);
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    pendingContext = undefined;
    auxiliaryTraces.clear();
    auxiliaryCounter = 0;
    observedAuxiliary.clear();
    if (!enabled) return;
    if (host.events) {
      subscriptions.push(
        host.events.on('pi-telemetry:request-context', (value) => {
          if (value && typeof value === 'object' && !Array.isArray(value))
            pendingContext = value as TelemetryRequestContext;
        }),
      );
      subscriptions.push(
        host.events.on('pi-telemetry:tool-context', (value) => {
          const request = value as { toolCallId?: unknown; respond?: unknown } | undefined;
          if (typeof request?.toolCallId === 'string' && typeof request.respond === 'function')
            request.respond(exporter.getToolContext?.(localSessionId, request.toolCallId));
        }),
      );
      subscriptions.push(
        host.events.on('pi-telemetry:span-context', (value) => {
          const request = value as
            | {
                parentToolCallId?: unknown;
                producer?: unknown;
                operation?: unknown;
                respond?: unknown;
              }
            | undefined;
          if (typeof request?.respond !== 'function') return;
          const parentToolCallId =
            typeof request.parentToolCallId === 'string' ? request.parentToolCallId : undefined;
          const producer = typeof request.producer === 'string' ? request.producer : undefined;
          const operation = typeof request.operation === 'string' ? request.operation : undefined;
          request.respond(
            exporter.getTelemetrySpan?.({
              sessionId: localSessionId,
              ...(parentSessionId ? { parentSessionId } : {}),
              ...(parentToolCallId ? { parentToolCallId } : {}),
              ...(currentTraceId ? { traceId: currentTraceId } : {}),
              ...(taskRunId ? { taskRunId } : {}),
              ...(producer ? { producer } : {}),
              ...(operation ? { operation } : {}),
            }),
          );
        }),
      );
      subscriptions.push(
        host.events.on('pi-telemetry:llm', (value) => {
          return publishExactAuxiliary(value).catch(() =>
            console.error('[pi-telemetry] auxiliary observation failed'),
          );
        }),
      );
    }
    // Prefer the runtime injected by the Pi-facing entry (`index.ts`): Pi's loader
    // only maps static host imports, so a dynamic import fails on standard installs
    // where the optional peer is absent from disk.
    let resolvedRuntime: TelemetryExtensionRuntime | undefined = runtime;
    if (!resolvedRuntime) {
      // Keep the runtime peer optional for callers importing programmatic exporters.
      resolvedRuntime = await import('@earendil-works/pi-coding-agent')
        .then((module) => ({ version: module.VERSION, convertToLlm: module.convertToLlm }))
        .catch(() => undefined);
    }
    if (resolvedRuntime) {
      const [major = 0, minor = 0, patch = 0] = resolvedRuntime.version.split('.').map(Number);
      supportsSettlement = major > 0 || minor > 84 || (minor === 84 && patch >= 2);
      convertMessages = resolvedRuntime.convertToLlm;
    } else if (!warnedMissingRuntime) {
      warnedMissingRuntime = true;
      console.warn(
        '[pi-telemetry] Pi runtime module is unavailable; settlement timing and LLM message conversion use their defaults',
      );
    }
    promptNumber = (ctx.sessionManager?.getEntries?.() ?? []).filter(
      (entry) => entry.type === 'message' && entry.message?.role === 'user',
    ).length;
  });

  host.listen('input', async (event) => {
    if (!enabled) return;
    if (event.streamingBehavior && currentTraceId) {
      promptNumber += 1;
      await exporter.publish({
        id: randomUUID(),
        traceId: currentTraceId,
        ...runtimeCorrelation,
        type:
          event.streamingBehavior === 'followUp'
            ? 'chat_turn_followup_queued'
            : 'chat_turn_steered',
        sessionId,
        ...(isSubagent
          ? { ...(parentSessionId ? { parentSessionId } : {}), childSessionId: localSessionId }
          : {}),
        createdAt: new Date().toISOString(),
        details: {
          input: !capturePayloads
            ? undefined
            : event.images?.length
              ? [
                  {
                    role: 'user',
                    content: displayContent(
                      [{ type: 'text', text: event.text }, ...event.images],
                      mediaEnabled,
                    ),
                  },
                ]
              : event.text,
          turnMode: event.streamingBehavior,
        },
      });
      return;
    }
    if (tracePublished)
      await completeTrace({ error: 'Run superseded by a new input', outcome: 'aborted' });
    exporter.setContext?.(pendingContext ?? {});
    pendingContext = undefined;
    promptNumber += 1;
    inputNumbered = true;
    pendingInput = capturePayloads ? event.text : undefined;
    pendingImages = capturePayloads ? (event.images ?? []) : [];
    contextHistory = undefined;
    hasFullContext = false;
    if (!isSubagent) {
      currentTraceId = presetRootTraceId ?? randomUUID().replace(/-/g, '');
      presetRootTraceId = undefined;
      host.correlationEnvironment.PI_TELEMETRY_TRACE_ID = currentTraceId;
      host.correlationEnvironment.PI_TELEMETRY_SESSION_ID = sessionId;
      host.correlationEnvironment.PI_TELEMETRY_OWNER_PID = String(process.pid);
    }
    traceStartTime = undefined;
    tracePublished = false;
    llmGenerationCounter = 0;
    pendingRequestHeaders = undefined;
  });

  host.listen('before_agent_start', (event) => {
    if (!capturePayloads) return;
    if ('prompt' in event) {
      pendingInput ??= event.prompt;
      pendingImages = event.images ?? pendingImages;
    } else {
      pendingInput ??=
        typeof event.message.content === 'string'
          ? event.message.content
          : textContentFromToolResult({ content: event.message.content });
      pendingImages =
        typeof event.message.content === 'string'
          ? []
          : event.message.content.filter((block) => block.type === 'image');
    }
    systemPrompt = event.systemPrompt;
  });
  host.listen('agent_start', (_event, ctx) => {
    if (!capturePayloads) return;
    systemPrompt = ctx.getSystemPrompt?.() ?? systemPrompt;
  });
  host.listen('context', (event) => {
    if (!capturePayloads) return;
    hasFullContext = false;
    contextHistory = (convertMessages ? convertMessages(event.messages) : event.messages)
      .map((message) => displayMessage(message))
      .filter((message) => message !== undefined);
  });
  host.listen('context_with_system', (event) => {
    if (!capturePayloads) return;
    hasFullContext = true;
    contextHistory = (convertMessages ? convertMessages(event.messages) : event.messages)
      .map((message, index) => displayMessage(message, index > 0))
      .filter((message) => message !== undefined);
  });

  host.listen('turn_start', async (event) => {
    if (!enabled) return;
    if (!currentTraceId) {
      currentTraceId =
        (isSubagent ? inheritedTraceId : undefined) ?? randomUUID().replace(/-/g, '');
      llmGenerationCounter = 0;
      pendingRequestHeaders = undefined;
      tracePublished = false;
    }
    if (!traceStartTime) {
      traceStartTime = event.timestamp;
    }

    if (!tracePublished) {
      if (pendingContext) {
        exporter.setContext?.(pendingContext);
        pendingContext = undefined;
      }
      tracePublished = true;
      if (!inputNumbered) promptNumber += 1;
      activePromptNumber = promptNumber;
      if (!isSubagent) {
        host.correlationEnvironment.PI_TELEMETRY_TRACE_ID = currentTraceId;
        host.correlationEnvironment.PI_TELEMETRY_SESSION_ID = sessionId;
        host.correlationEnvironment.PI_TELEMETRY_OWNER_PID = String(process.pid);
      }
      const input: JsonValue | undefined = pendingImages.length
        ? [
            {
              role: 'user',
              content: displayContent(
                [{ type: 'text', text: pendingInput ?? '' }, ...pendingImages],
                mediaEnabled,
              ),
            },
          ]
        : pendingInput;
      if (isSubagent) {
        const details = subagentLifecycleDetails({
          agent: subagentAgent,
          input,
        });
        await exporter.publish({
          id: randomUUID(),
          traceId: currentTraceId,
          ...runtimeCorrelation,
          type: 'subagent_started',
          ...(inheritedParentToolCallId ? { parentToolCallId: inheritedParentToolCallId } : {}),
          sessionId,
          promptNumber: activePromptNumber,
          ...(parentSessionId ? { parentSessionId } : {}),
          childSessionId: localSessionId,
          createdAt: new Date(event.timestamp).toISOString(),
          ...(details ? { details } : {}),
        });
      } else {
        await exporter.publish({
          id: randomUUID(),
          traceId: currentTraceId,
          ...runtimeCorrelation,
          type: 'chat_turn_started',
          sessionId,
          promptNumber: activePromptNumber,
          createdAt: new Date(event.timestamp).toISOString(),
          ...(input !== undefined ? { details: { input } } : {}),
        });
      }
      pendingInput = undefined;
      pendingImages = [];
    }
  });

  host.listen('agent_end', async (event) => {
    if (!enabled) return;
    finalMessages = event.messages;
    if (!supportsSettlement) await completeTrace();
  });

  host.listen('agent_before_settle', (event) => {
    if (!enabled) return;
    boundaryFailure =
      event.outcome === 'completed'
        ? {}
        : {
            error: event.outcome === 'aborted' ? 'Run cancelled' : 'Run failed',
            outcome: event.outcome,
          };
  });

  host.listen('agent_settled', async (event, ctx) => {
    if (!enabled) return;
    if (event.aborted && !boundaryFailure.error) {
      boundaryFailure = { error: 'Run cancelled', outcome: 'aborted' };
    }
    await completeTrace();
    flushInBackground(ctx);
    showStatus(ctx);
  });

  async function completeTrace(forcedFailure?: { error: string; outcome: string }): Promise<void> {
    if (!currentTraceId) return;
    const now = Date.now();
    const durationMs = traceStartTime ? now - traceStartTime : undefined;
    const output = capturePayloads ? extractLastOutput(finalMessages) : undefined;
    const lastAssistant = [...finalMessages]
      .reverse()
      .find(
        (message) =>
          message &&
          typeof message === 'object' &&
          (message as Record<string, unknown>).role === 'assistant',
      );
    const failure =
      forcedFailure ?? (boundaryFailure.error ? boundaryFailure : messageFailure(lastAssistant));
    if (generationOpen)
      await failOpenGeneration(
        failure.error ?? 'Generation interrupted before settlement',
        failure.outcome ?? 'aborted',
      );
    for (const [toolCallId, tool] of toolStarts) {
      await exporter.publish({
        id: randomUUID(),
        ...observationLineage(currentTraceId),
        toolCallId,
        toolName: tool.toolName,
        status: 'failed',
        createdAt: new Date().toISOString(),
        error: 'Tool interrupted before settlement',
      });
    }
    toolStarts.clear();

    if (isSubagent) {
      const details = subagentLifecycleDetails({
        agent: subagentAgent,
        output,
      });
      await exporter.publish({
        id: randomUUID(),
        traceId: currentTraceId,
        ...runtimeCorrelation,
        type:
          failure.outcome === 'aborted'
            ? 'subagent_cancelled'
            : failure.error
              ? 'subagent_failed'
              : 'subagent_completed',
        ...(failure.error ? { error: failure.error } : {}),
        sessionId,
        promptNumber: activePromptNumber,
        ...(parentSessionId ? { parentSessionId } : {}),
        childSessionId: localSessionId,
        createdAt: new Date(now).toISOString(),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(details ? { details } : {}),
      });
    } else {
      await exporter.publish({
        id: randomUUID(),
        traceId: currentTraceId,
        ...runtimeCorrelation,
        type: failure.error ? 'chat_turn_failed' : 'chat_turn_completed',
        ...(failure.error ? { error: failure.error } : {}),
        sessionId,
        promptNumber: activePromptNumber,
        createdAt: new Date(now).toISOString(),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(output !== undefined || failure.outcome
          ? {
              details: {
                ...(output !== undefined ? { output } : {}),
                ...(failure.outcome ? { outcome: failure.outcome } : {}),
              },
            }
          : {}),
      });
    }
    currentTraceId = undefined;
    tracePublished = false;
    traceStartTime = undefined;
    finalMessages = [];
    inputNumbered = false;
    boundaryFailure = {};
    restoreCorrelation();
    exporter.setContext?.({});
  }

  host.listen('tool_execution_start', async (event) => {
    if (!enabled) return;
    if (!currentTraceId) return;
    if (toolStarts.size >= 512) toolStarts.delete(toolStarts.keys().next().value!);
    toolStarts.set(event.toolCallId, { startedAt: Date.now(), toolName: event.toolName });

    await exporter.publish({
      id: randomUUID(),
      ...observationLineage(currentTraceId),
      toolCallId: event.toolCallId,
      ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
      toolName: event.toolName,
      status: 'started',
      createdAt: new Date().toISOString(),
      ...(capturePayloads ? { args: event.args as JsonObject } : {}),
    });
  });

  host.listen('tool_execution_end', async (event) => {
    if (!enabled) return;
    if (!currentTraceId) return;
    toolStarts.delete(event.toolCallId);
    const resultDetails =
      capturePayloads || event.isError
        ? toolEventDetails(event.result, event.isError, capturePayloads)
        : {};

    await exporter.publish({
      id: randomUUID(),
      ...observationLineage(currentTraceId),
      toolCallId: event.toolCallId,
      ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
      toolName: event.toolName,
      status: event.isError ? 'failed' : 'completed',
      createdAt: new Date().toISOString(),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      ...resultDetails,
      ...(capturePayloads &&
      !event.isError &&
      Array.isArray(event.result?.content) &&
      !shouldSuppressToolOutput(event.result?.details)
        ? {
            details: {
              ...resultDetails.details,
              displayOutput: displayContent(event.result?.content, mediaEnabled),
            },
          }
        : {}),
    });
  });

  function auxiliaryObservationName(
    source: TelemetryAuxiliaryEvent['source'],
    name?: string,
  ): string {
    auxiliaryCounter = Math.min(auxiliaryCounter + 1, 999_999);
    const purpose = {
      compaction: 'Compaction',
      branch_summary: 'Branch Summary',
      tool: 'Tool LLM Usage',
    }[source];
    return `${purpose}${typeof name === 'string' && name ? ` [${name.slice(0, 40)}]` : ''} [#${auxiliaryCounter}]`;
  }

  async function publishExactAuxiliary(value: unknown): Promise<void> {
    if (!enabled || !value || typeof value !== 'object' || Array.isArray(value)) return;
    const event = value as TelemetryAuxiliaryEvent;
    if (
      !['compaction', 'branch_summary', 'tool'].includes(event.source) ||
      !['started', 'completed', 'failed'].includes(event.status) ||
      typeof event.llmGenerationId !== 'string' ||
      !event.llmGenerationId ||
      event.llmGenerationId.length > 128 ||
      typeof event.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(event.createdAt)) ||
      Date.parse(event.createdAt) > Date.now() + 300_000 ||
      !event.model ||
      typeof event.model.model !== 'string' ||
      typeof event.model.provider !== 'string'
    ) {
      console.error('[pi-telemetry] invalid auxiliary observation');
      return;
    }
    const key = `${event.source}:${event.parentToolCallId ?? ''}`;
    if (observedAuxiliary.size >= 512)
      observedAuxiliary.delete(observedAuxiliary.values().next().value!);
    observedAuxiliary.add(key);
    const previous = auxiliaryTraces.get(event.llmGenerationId);
    const observationName =
      previous?.observationName ?? auxiliaryObservationName(event.source, event.observationName);
    let traceId = previous?.traceId ?? currentTraceId;
    if (!traceId) traceId = randomUUID().replace(/-/g, '');
    if (event.status === 'started') {
      if (auxiliaryTraces.size >= 512) auxiliaryTraces.delete(auxiliaryTraces.keys().next().value!);
      auxiliaryTraces.set(event.llmGenerationId, { traceId, observationName });
    } else auxiliaryTraces.delete(event.llmGenerationId);
    await exporter.publish({
      id: randomUUID(),
      ...observationLineage(traceId),
      llmGenerationId: event.llmGenerationId,
      source: event.source,
      status: event.status,
      model: event.model,
      createdAt: event.createdAt,
      ...Object.fromEntries(
        [
          'input',
          'output',
          'displayInput',
          'displayOutput',
          'usage',
          'completionStartTime',
          'error',
          'stopReason',
          'responseId',
          'requestedModel',
          'api',
          'parentToolCallId',
          'durationMs',
        ].flatMap((key) => {
          const value = (event as unknown as Record<string, unknown>)[key];
          return value === undefined ? [] : [[key, value]];
        }),
      ),
      ...(event.status === 'failed' && !event.error
        ? { error: 'Auxiliary model call failed' }
        : {}),
      observationName,
      modelParameters: {
        ...event.modelParameters,
        modelAttribution: 'producer',
        timingAttribution: 'producer',
      },
    });
  }

  async function publishAuxiliary(
    source: 'compaction' | 'branch_summary' | 'tool',
    ctx: FeatureContext,
    entry: { summary?: string; usage?: unknown; fromHook?: boolean; error?: string },
    startedAt?: number,
    parentToolCallId?: string,
  ): Promise<void> {
    if (observedAuxiliary.has(`${source}:${parentToolCallId ?? ''}`)) return;
    const now = Date.now();
    const traceId = currentTraceId ?? randomUUID().replace(/-/g, '');
    const base = {
      id: randomUUID(),
      ...observationLineage(traceId),
      llmGenerationId: `${source}-${randomUUID()}`,
      source,
      observationName: auxiliaryObservationName(source),
      model: { provider: 'unknown', model: 'unknown' },
      modelParameters: {
        modelAttribution: 'unreported',
        timingAttribution: startedAt === undefined ? 'usage-report' : 'operation',
        ...(source !== 'tool' ? { sessionModel: modelConfigFromCtx(ctx).model } : {}),
      },
      ...(parentToolCallId ? { parentToolCallId } : {}),
    };
    await exporter.publish({
      ...base,
      status: 'started',
      createdAt: new Date(startedAt ?? now).toISOString(),
    });
    await exporter.publish({
      ...base,
      id: randomUUID(),
      status: entry.error ? 'failed' : 'completed',
      ...(entry.error ? { error: entry.error } : {}),
      createdAt: new Date(now).toISOString(),
      ...(capturePayloads && entry.summary !== undefined
        ? { output: entry.summary, displayOutput: { role: 'assistant', content: entry.summary } }
        : {}),
      ...(entry.usage && typeof entry.usage === 'object'
        ? {
            usage: mapUsage(
              entry.usage as Record<string, unknown>,
              source === 'tool' || entry.fromHook ? undefined : hasModelPricing(ctx),
            ),
          }
        : {}),
    });
  }

  host.listen('tool_result', async (event, ctx) => {
    if (!enabled) return;
    if (!currentTraceId || !event.usage) return;
    await publishAuxiliary(
      'tool',
      ctx,
      { usage: event.usage },
      toolStarts.get(event.toolCallId)?.startedAt,
      event.toolCallId,
    );
  });

  host.listen('session_before_compact', () => {
    if (!enabled) return;
    observedAuxiliary.delete('compaction:');
    compactionStartedAt = Date.now();
  });
  host.listen('session_compact_failed', async (event, ctx) => {
    if (!enabled) return;
    const startedAt = compactionStartedAt;
    compactionStartedAt = undefined;
    await publishAuxiliary(
      'compaction',
      ctx,
      { error: event.aborted ? 'Compaction cancelled' : event.errorMessage || 'Compaction failed' },
      startedAt,
    );
  });
  host.listen('session_before_tree', () => {
    if (!enabled) return;
    observedAuxiliary.delete('branch_summary:');
    branchSummaryStartedAt = Date.now();
  });
  host.listen('session_tree', async (event, ctx) => {
    if (!enabled) return;
    const startedAt = branchSummaryStartedAt;
    branchSummaryStartedAt = undefined;
    if (event.summaryEntry)
      await publishAuxiliary('branch_summary', ctx, event.summaryEntry, startedAt);
  });

  function generationDisplayInput(): JsonValue {
    if (hasFullContext) return contextHistory ?? [];
    const messages: JsonObject[] = [
      ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
      ...(contextHistory ?? []),
    ];
    const active = new Set(host.getActiveTools?.() ?? []);
    const tools = (host.getAllTools?.() ?? [])
      .filter((tool) => active.has(tool.name))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: toTelemetryValue(tool.parameters),
      }));
    if (tools.length && messages[0]) messages[0] = { ...messages[0], tools };
    return messages;
  }

  async function publishStream(): Promise<void> {
    if (currentTraceId && streamStartedAt !== undefined) {
      const endedAt = Date.now();
      await exporter.publish({
        id: randomUUID(),
        ...observationLineage(currentTraceId),
        llmGenerationId: `gen-${llmGenerationCounter}`,
        createdAt: new Date(streamStartedAt).toISOString(),
        durationMs: endedAt - streamStartedAt,
        ...(streamInput !== undefined ? { input: streamInput } : {}),
        streamEvents,
      });
      streamInput = undefined;
      streamStartedAt = undefined;
      streamEvents = [];
      streamBytes = 0;
      streamTruncated = false;
      hasProviderFrames = false;
    }
  }

  async function failOpenGeneration(error: string, stopReason: string): Promise<void> {
    if (!currentTraceId || !generationOpen) return;
    generationOpen = false;
    await publishStream();
    await exporter.publish({
      id: randomUUID(),
      ...observationLineage(currentTraceId),
      llmGenerationId: `gen-${llmGenerationCounter}`,
      status: 'failed',
      createdAt: new Date().toISOString(),
      model: lastModelConfig,
      error,
      stopReason,
      modelParameters: requestParameters,
      ...providerHeaders,
      ...(completionStartTime ? { completionStartTime } : {}),
    });
  }

  host.listen('before_provider_request', async (event, ctx) => {
    if (!enabled) return;
    if (!currentTraceId) return;
    if (generationOpen) await failOpenGeneration('Superseded by provider retry', 'superseded');
    llmGenerationCounter++;
    generationOpen = true;
    lastModelConfig = modelConfigFromCtx(ctx);
    modelPricingKnown = hasModelPricing(ctx);
    requestParameters = modelParameters(event.payload, ctx.thinkingLevel);
    providerHeaders = pendingRequestHeaders ? { requestHeaders: pendingRequestHeaders } : {};
    pendingRequestHeaders = undefined;
    if (capturePayloads) systemPrompt = ctx.getSystemPrompt?.() ?? systemPrompt;
    completionStartTime = undefined;
    streamStartedAt = includeLlmStream ? Date.now() : undefined;
    streamInput = includeLlmStream && capturePayloads ? (event.payload as JsonValue) : undefined;
    streamEvents = [];
    streamBytes = 0;
    streamTruncated = false;
    hasProviderFrames = false;

    const displayInput = capturePayloads
      ? (providerDisplayInput(event.payload) ??
        (contextHistory || systemPrompt ? generationDisplayInput() : undefined))
      : undefined;
    await exporter.publish({
      id: randomUUID(),
      ...observationLineage(currentTraceId),
      llmGenerationId: `gen-${llmGenerationCounter}`,
      observationName: `llm-generation [${isSubagent ? 'subagent' : 'main'}] [#${Math.min(llmGenerationCounter, 999_999)}]`,
      source: 'agent',
      status: 'started',
      createdAt: new Date().toISOString(),
      model: lastModelConfig,
      ...(capturePayloads ? { input: event.payload as JsonValue } : {}),
      modelParameters: requestParameters,
      ...providerHeaders,
      ...(displayInput !== undefined ? { displayInput } : {}),
    });
  });

  host.listen('before_provider_headers', (event) => {
    if (enabled && capturePayloads && currentTraceId)
      pendingRequestHeaders = captureProviderHeaders(event.headers);
  });

  host.listen('after_provider_response', async (event) => {
    if (!enabled) return;
    if (capturePayloads && generationOpen)
      providerHeaders.responseHeaders = captureProviderHeaders(event.headers);
    if (event.status >= 400) await failOpenGeneration(`HTTP ${event.status}`, 'error');
  });

  host.listen('provider_stream_event', (event) => {
    if (!includeLlmStream || !capturePayloads || !generationOpen || streamTruncated) return;
    if (!hasProviderFrames) {
      streamEvents = [];
      streamBytes = 0;
      hasProviderFrames = true;
    }
    captureFrame(event.data);
  });

  function captureFrame(frame: unknown): void {
    if (frame === undefined) return;
    // Reserve array formatting and a final truncation marker before encoding.
    const encoded = serializeTelemetryValue(frame, MAX_STREAM_CAPTURE_BYTES - streamBytes - 100);
    if (encoded !== undefined) {
      streamEvents.push(JSON.parse(encoded));
      streamBytes += Buffer.byteLength(encoded) + 1;
    } else {
      streamEvents.push({ type: 'truncated', maxBytes: MAX_STREAM_CAPTURE_BYTES });
      streamTruncated = true;
    }
  }

  host.listen('message_update', async (event) => {
    if (!enabled) return;
    if (!currentTraceId || !generationOpen) return;
    const update = event.assistantMessageEvent as unknown as Record<string, unknown>;
    if (!completionStartTime && hasFirstToken(update, event.message)) {
      completionStartTime = new Date().toISOString();
    }
    if (!includeLlmStream || !capturePayloads || streamTruncated) return;
    const { partial: _partial, message: _message, error: _error, ...frame } = update;
    if (!hasProviderFrames) captureFrame(frame);
  });

  host.listen('message_end', async (event) => {
    if (!enabled) return;
    if (!currentTraceId || !generationOpen) return;
    const msg = event.message as unknown as Record<string, unknown>;
    if (msg.role !== 'assistant') return;
    generationOpen = false;

    const content = capturePayloads
      ? (simplifyContent(msg.content) ?? extractOutput(event.message))
      : undefined;
    const usage = msg.usage as Record<string, unknown> | undefined;
    const mapped = usage ? mapUsage(usage, modelPricingKnown) : undefined;
    const failure = messageFailure(msg);
    const displayOutput = capturePayloads ? displayMessage(msg) : undefined;

    await publishStream();

    const output: JsonObject = {};
    if (content !== undefined) output.content = content;
    if (usage !== undefined) output.usage = usage as JsonValue;

    await exporter.publish({
      id: randomUUID(),
      ...observationLineage(currentTraceId),
      llmGenerationId: `gen-${llmGenerationCounter}`,
      observationName: `llm-generation [${isSubagent ? 'subagent' : 'main'}] [#${Math.min(llmGenerationCounter, 999_999)}]`,
      source: 'agent',
      status: failure.error ? 'failed' : 'completed',
      ...(failure.error ? { error: failure.error } : {}),
      createdAt: new Date().toISOString(),
      model: {
        ...lastModelConfig,
        model:
          typeof msg.responseModel === 'string'
            ? msg.responseModel
            : typeof msg.model === 'string'
              ? msg.model
              : lastModelConfig.model,
        ...(typeof msg.provider === 'string' ? { provider: msg.provider } : {}),
      },
      requestedModel: lastModelConfig.model,
      modelParameters: requestParameters,
      ...providerHeaders,
      ...(completionStartTime ? { completionStartTime } : {}),
      ...(typeof msg.api === 'string' ? { api: msg.api } : {}),
      ...(Object.keys(output).length > 0 ? { output } : {}),
      ...(displayOutput ? { displayOutput } : {}),
      ...(mapped ? { usage: mapped } : {}),
      ...(typeof msg.responseId === 'string' ? { responseId: msg.responseId } : {}),
      ...(typeof msg.stopReason === 'string' ? { stopReason: msg.stopReason } : {}),
    });
  });

  host.listen('model_select', async (event) => {
    if (!enabled) return;
    if (!currentTraceId) return;
    const evt = event as unknown as Record<string, unknown>;
    const model = evt.model as Record<string, unknown> | undefined;
    const previousModel = evt.previousModel as Record<string, unknown> | undefined;

    await exporter.publish({
      id: randomUUID(),
      traceId: currentTraceId,
      ...runtimeCorrelation,
      type: 'chat_turn_steered',
      sessionId,
      createdAt: new Date().toISOString(),
      details: {
        eventType: 'model_switch',
        from: previousModel
          ? {
              provider: String(previousModel.provider ?? 'unknown'),
              model: String(previousModel.id ?? 'unknown'),
            }
          : null,
        to: model
          ? {
              provider: String(model.provider ?? 'unknown'),
              model: String(model.id ?? 'unknown'),
            }
          : null,
        source: String(evt.source ?? 'unknown'),
      } as JsonObject,
    });
  });

  host.listen('session_compact', async (event, ctx) => {
    if (!enabled) return;
    const startedAt = compactionStartedAt;
    compactionStartedAt = undefined;
    if (event.compactionEntry?.summary !== undefined || event.compactionEntry?.usage) {
      await publishAuxiliary('compaction', ctx, event.compactionEntry, startedAt);
    }
    if (!currentTraceId) return;
    const evt = event as unknown as Record<string, unknown>;

    await exporter.publish({
      id: randomUUID(),
      traceId: currentTraceId,
      ...runtimeCorrelation,
      type: 'chat_turn_steered',
      sessionId,
      createdAt: new Date().toISOString(),
      details: {
        eventType: 'session_compact',
        fromExtension: (evt.fromExtension as boolean) ?? false,
      } as JsonObject,
    });
  });

  host.listen('session_shutdown', async () => {
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    if (pendingFlush) await pendingFlush;
    pendingFlush = undefined;
    await exporter.close?.();
    restoreCorrelation();
  });
}
