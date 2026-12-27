import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { dispatch } from './model-compat.js';

// Registry-only hosts omit the global transport from their bundles.
function legacyDispatch() {
  if (!dispatch) throw new Error('This host requires a model registry.');
  return dispatch;
}

/** Credentials from `ModelRegistry.getApiKeyAndHeaders`, used only when Pi lacks registry requests. */
export type ModelRequestAuth = Pick<SimpleStreamOptions, 'apiKey' | 'headers'>;

/**
 * Structural subset of upstream `@earendil-works/pi-telemetry`'s `TelemetrySpan`.
 * Defined locally so exported `.d.ts` files remain compatible with `@earendil-works/pi-ai >= 0.80.10`.
 */
export interface ModelTelemetrySpan {
  startSpan<T>(
    options: {
      name: string;
      attributes?: Record<
        string,
        | string
        | number
        | boolean
        | readonly string[]
        | readonly number[]
        | readonly boolean[]
        | undefined
      >;
    },
    callback: (span: ModelTelemetrySpan) => T | Promise<T>,
  ): Promise<T>;
  addEvent(
    name: string,
    attributes?: Record<
      string,
      | string
      | number
      | boolean
      | readonly string[]
      | readonly number[]
      | readonly boolean[]
      | undefined
    >,
  ): void;
  setAttributes(
    attributes: Record<
      string,
      | string
      | number
      | boolean
      | readonly string[]
      | readonly number[]
      | readonly boolean[]
      | undefined
    >,
  ): void;
  setStatus(
    status: { status: 'ok' } | { status: 'error'; error?: { name: string; message: string } },
  ): void;
}

/** Stream options compatible with Pi >= 0.80.10 while accepting optional Pi 1.8+ telemetry spans. */
export type ModelStreamOptions = Omit<SimpleStreamOptions, 'telemetry'> & {
  telemetry?: ModelTelemetrySpan;
};

/** Request method of Pi's `ModelRegistry`; Pi 0.86 and later provide it. */
export interface ModelRequestRegistry {
  streamSimple?(
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream;
}

const INERT_TELEMETRY_SPAN: ModelTelemetrySpan = {
  addEvent() {},
  setAttributes() {},
  setStatus() {},
  startSpan(_options, callback) {
    try {
      return Promise.resolve(callback(INERT_TELEMETRY_SPAN));
    } catch (error) {
      return Promise.reject(error);
    }
  },
};

/**
 * Stream a model request through Pi's registry. The registry reaches providers registered with
 * `pi.registerProvider()` and resolves credentials per request; older Pi uses pi-ai compat with `auth`.
 *
 * When `options.telemetry` is provided and the underlying runtime does not emit an upstream
 * `pi.ai.request` span itself (such as Pi 1.8.0's `ModelRuntime.streamSimple` or the compat
 * fallback), observes the stream once using the `pi.ai.request` schema so callers always get a
 * single upstream child span without double instrumentation.
 */
export function streamModelRequest(
  registry: ModelRequestRegistry,
  model: Model<Api>,
  context: Context,
  options: ModelStreamOptions,
  auth: ModelRequestAuth,
): AssistantMessageEventStream {
  const telemetry = options.telemetry;
  if (!telemetry) {
    if (registry.streamSimple) {
      return registry.streamSimple(model, context, options as SimpleStreamOptions);
    }
    return legacyDispatch().streamSimple(model, context, {
      ...(options as SimpleStreamOptions),
      ...definedAuth(auth),
    });
  }

  let upstreamObserved = false;
  let fallbackActive = false;
  // Inherit extra capabilities (such as `metrics`, `propagation`, `addLink`) from `telemetry`.
  // Define own descriptors so frozen inputs (such as upstream NOOP_TELEMETRY_CONTEXT) never
  // throw TypeError under strict mode when shadowing read-only inherited properties.
  const origPropagation = (
    telemetry as unknown as {
      propagation?: {
        inject?: (ctx: unknown) => unknown;
        extract?: (carrier: unknown) => unknown;
      };
    }
  ).propagation;
  const detector = Object.create(telemetry, {
    startSpan: {
      value: (
        spanOptions: Parameters<ModelTelemetrySpan['startSpan']>[0],
        callback: Parameters<ModelTelemetrySpan['startSpan']>[1],
      ) => {
        if (spanOptions.name === 'pi.ai.request') {
          if (fallbackActive) {
            return INERT_TELEMETRY_SPAN.startSpan(spanOptions, callback);
          }
          upstreamObserved = true;
        }
        return telemetry.startSpan(spanOptions, callback);
      },
      configurable: true,
      enumerable: true,
      writable: true,
    },
  }) as ModelTelemetrySpan;
  if (origPropagation && typeof origPropagation.inject === 'function') {
    const inject = origPropagation.inject.bind(origPropagation);
    const wrappedPropagation = Object.create(origPropagation, {
      inject: {
        value: (ctx: unknown) => inject(ctx === detector ? telemetry : ctx),
        configurable: true,
        enumerable: true,
        writable: true,
      },
    });
    Object.defineProperty(detector, 'propagation', {
      value: wrappedPropagation,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }

  const dispatchOptions = {
    ...options,
    telemetry: detector,
  } as unknown as SimpleStreamOptions;
  const inner = registry.streamSimple
    ? registry.streamSimple(model, context, dispatchOptions)
    : legacyDispatch().streamSimple(model, context, { ...dispatchOptions, ...definedAuth(auth) });

  if (upstreamObserved) {
    return inner;
  }

  fallbackActive = true;
  return observeFallbackStream(inner, model, options, telemetry);
}

/**
 * Complete a model request as {@link streamModelRequest} does. The registry path streams because only
 * the registry's stream routes virtual models to a concrete model.
 */
export function completeModelRequest(
  registry: ModelRequestRegistry,
  model: Model<Api>,
  context: Context,
  options: ModelStreamOptions,
  auth: ModelRequestAuth,
): Promise<AssistantMessage> {
  if (options.telemetry || registry.streamSimple) {
    return streamModelRequest(registry, model, context, options, auth).result();
  }
  return legacyDispatch().complete(model, context, {
    ...(options as SimpleStreamOptions),
    ...definedAuth(auth),
  });
}

/** Event bus shape used to request the active telemetry span without coupling to pi-telemetry. */
export interface TelemetrySpanEventBus {
  emit(channel: string, data: unknown): void;
}

export interface ResolveTelemetrySpanOptions {
  parentToolCallId?: string;
  producer?: string;
  operation?: string;
}

/**
 * Ask `pi-telemetry` for the active upstream `TelemetrySpan` over `pi.events`.
 * Returns `undefined` when `pi-telemetry` is absent, disabled, or predates this event.
 */
export function resolveActiveTelemetrySpan(
  events: TelemetrySpanEventBus | undefined,
  options?: ResolveTelemetrySpanOptions,
): ModelTelemetrySpan | undefined {
  if (!events) return undefined;
  let resolved: ModelTelemetrySpan | undefined;
  events.emit('pi-telemetry:span-context', {
    ...(options?.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
    ...(options?.producer ? { producer: options.producer } : {}),
    ...(options?.operation ? { operation: options.operation } : {}),
    respond: (span: unknown) => {
      if (
        span &&
        typeof span === 'object' &&
        typeof (span as { startSpan?: unknown }).startSpan === 'function'
      ) {
        resolved = span as ModelTelemetrySpan;
      }
    },
  });
  return resolved;
}

function observeFallbackStream(
  source: AssistantMessageEventStream,
  model: Model<Api>,
  options: ModelStreamOptions,
  telemetry: ModelTelemetrySpan,
): AssistantMessageEventStream {
  let activeSpan: ModelTelemetrySpan | undefined;
  let finishSpan!: () => void;
  let finished = false;
  const spanDone = new Promise<void>((resolveDone) => {
    finishSpan = resolveDone;
  });

  const reasoning = typeof options.reasoning === 'string' ? options.reasoning : undefined;
  try {
    void Promise.resolve(
      telemetry.startSpan(
        {
          name: 'pi.ai.request',
          attributes: {
            provider: model.provider,
            api: model.api,
            model: model.id,
            ...(reasoning ? { reasoning } : {}),
          },
        },
        (span) => {
          activeSpan = span;
          return spanDone;
        },
      ),
    ).catch(() => {});
  } catch {
    // Telemetry failures must never disrupt model streaming.
  }

  let firstEvent = true;
  const toolChars = new Map<number, number>();
  const seenEvents = new WeakSet<object>();

  const settle = (finalMessage: AssistantMessage | undefined, thrown?: unknown) => {
    if (finished) return;
    finished = true;
    try {
      if (activeSpan) {
        if (finalMessage) {
          const usage = finalMessage.usage;
          activeSpan.setAttributes({
            stop: finalMessage.stopReason,
            ...(typeof usage?.input === 'number' ? { 'usage.input': usage.input } : {}),
            ...(typeof usage?.output === 'number' ? { 'usage.output': usage.output } : {}),
            ...(typeof usage?.cacheRead === 'number'
              ? { 'usage.cache_read': usage.cacheRead }
              : {}),
            ...(typeof usage?.cacheWrite === 'number'
              ? { 'usage.cache_write': usage.cacheWrite }
              : {}),
            ...(typeof usage?.cost?.total === 'number' ? { 'cost.total': usage.cost.total } : {}),
            ...(typeof finalMessage.responseId === 'string'
              ? { 'response.id': finalMessage.responseId }
              : {}),
          });
          if (finalMessage.stopReason === 'error') {
            activeSpan.setStatus({
              status: 'error',
              error: {
                name: 'provider_error',
                message: (finalMessage.errorMessage ?? '').slice(0, 500),
              },
            });
          }
        } else if (thrown !== undefined) {
          activeSpan.setStatus({
            status: 'error',
            error: {
              name: thrown instanceof Error ? thrown.name : 'Error',
              message: (thrown instanceof Error ? thrown.message : String(thrown)).slice(0, 500),
            },
          });
        }
      }
    } catch {
      // Telemetry failures must never block stream completion.
    } finally {
      finishSpan();
    }
  };

  const observeEvent = (event: unknown) => {
    if (finished || !event || typeof event !== 'object') return;
    if (seenEvents.has(event)) return;
    seenEvents.add(event);
    const e = event as Record<string, unknown>;
    try {
      if (firstEvent) {
        firstEvent = false;
        activeSpan?.addEvent('pi.ai.first_chunk');
      }
      if (
        e.type === 'toolcall_delta' &&
        typeof e.contentIndex === 'number' &&
        typeof e.delta === 'string'
      ) {
        toolChars.set(e.contentIndex, (toolChars.get(e.contentIndex) ?? 0) + e.delta.length);
      } else if (
        (e.type === 'text_end' || e.type === 'thinking_end') &&
        typeof e.contentIndex === 'number' &&
        typeof e.content === 'string'
      ) {
        activeSpan?.addEvent('pi.ai.block', {
          type: e.type === 'text_end' ? 'text' : 'thinking',
          index: e.contentIndex,
          chars: e.content.length,
        });
      } else if (e.type === 'toolcall_end' && typeof e.contentIndex === 'number') {
        const chars = toolChars.get(e.contentIndex) ?? 0;
        toolChars.delete(e.contentIndex);
        const toolName = (e.toolCall as { name?: unknown } | undefined)?.name;
        activeSpan?.addEvent('pi.ai.block', {
          type: 'tool_call',
          index: e.contentIndex,
          chars,
          ...(typeof toolName === 'string' ? { tool: toolName } : {}),
        });
      } else if (e.type === 'done') {
        settle(e.message as AssistantMessage | undefined);
      } else if (e.type === 'error') {
        settle(e.error as AssistantMessage | undefined);
      }
    } catch {
      // Telemetry failures must never disrupt stream events.
    }
  };

  const mutable = source as unknown as {
    queue?: unknown;
    push?: (event: unknown) => void;
    end?: (result?: AssistantMessage) => void;
    [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
  };
  // Observe any events already queued synchronously before streamSimple() returned,
  // without consuming them from the stream so the caller still receives every event.
  // Supports both upstream EventStream's FifoQueue ({ outgoing, incoming }) and plain arrays.
  for (const queued of peekQueuedEvents(mutable.queue)) {
    observeEvent(queued);
  }
  if (typeof mutable.push === 'function') {
    const origPush = mutable.push.bind(source);
    mutable.push = (event: unknown) => {
      observeEvent(event);
      origPush(event);
    };
  }
  const rawIterator = mutable[Symbol.asyncIterator];
  if (typeof rawIterator === 'function') {
    const origIterator = rawIterator.bind(source);
    mutable[Symbol.asyncIterator] = () => {
      const inner = origIterator();
      return {
        async next() {
          const step = await inner.next();
          if (!step.done) observeEvent(step.value);
          return step;
        },
        ...(typeof inner.return === 'function'
          ? { return: (value?: unknown) => inner.return!(value) }
          : {}),
        ...(typeof inner.throw === 'function'
          ? { throw: (err?: unknown) => inner.throw!(err) }
          : {}),
      };
    };
  }
  if (typeof mutable.end === 'function') {
    const origEnd = mutable.end.bind(source);
    mutable.end = (result?: AssistantMessage) => {
      settle(result);
      origEnd(result);
    };
  }
  if (typeof source.result === 'function') {
    void source.result().then(
      (message) => settle(message),
      (error) => settle(undefined, error),
    );
  }
  return source;
}

function peekQueuedEvents(queue: unknown): unknown[] {
  if (Array.isArray(queue)) return queue;
  if (!queue || typeof queue !== 'object') return [];
  const fifo = queue as { outgoing?: unknown; incoming?: unknown };
  const events: unknown[] = [];
  if (Array.isArray(fifo.outgoing)) {
    for (let i = fifo.outgoing.length - 1; i >= 0; i -= 1) {
      events.push(fifo.outgoing[i]);
    }
  }
  if (Array.isArray(fifo.incoming)) {
    for (const item of fifo.incoming) {
      events.push(item);
    }
  }
  return events;
}

function definedAuth({ apiKey, headers }: ModelRequestAuth): ModelRequestAuth {
  return { ...(apiKey ? { apiKey } : {}), ...(headers ? { headers } : {}) };
}
