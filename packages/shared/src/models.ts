import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { complete, streamSimple } from '@earendil-works/pi-ai/compat';

/** Credentials from `ModelRegistry.getApiKeyAndHeaders`, used only when Pi lacks registry requests. */
export type ModelRequestAuth = Pick<SimpleStreamOptions, 'apiKey' | 'headers'>;

/** Request method of Pi's `ModelRegistry`; Pi 0.86 and later provide it. */
export interface ModelRequestRegistry {
  streamSimple?(
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream;
}

/**
 * Stream a model request through Pi's registry. The registry reaches providers registered with
 * `pi.registerProvider()` and resolves credentials per request; older Pi uses pi-ai compat with `auth`.
 */
export function streamModelRequest(
  registry: ModelRequestRegistry,
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
  auth: ModelRequestAuth,
): AssistantMessageEventStream {
  if (registry.streamSimple) return registry.streamSimple(model, context, options);
  return streamSimple(model, context, { ...options, ...definedAuth(auth) });
}

/**
 * Complete a model request as {@link streamModelRequest} does. The registry path streams because only
 * the registry's stream routes virtual models to a concrete model.
 */
export function completeModelRequest(
  registry: ModelRequestRegistry,
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
  auth: ModelRequestAuth,
): Promise<AssistantMessage> {
  if (registry.streamSimple) return registry.streamSimple(model, context, options).result();
  return complete(model, context, { ...options, ...definedAuth(auth) });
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
): SimpleStreamOptions['telemetry'] {
  if (!events) return undefined;
  let resolved: SimpleStreamOptions['telemetry'];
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
        resolved = span as SimpleStreamOptions['telemetry'];
      }
    },
  });
  return resolved;
}

function definedAuth({ apiKey, headers }: ModelRequestAuth): ModelRequestAuth {
  return { ...(apiKey ? { apiKey } : {}), ...(headers ? { headers } : {}) };
}
