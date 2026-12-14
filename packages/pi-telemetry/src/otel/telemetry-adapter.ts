import {
  type Attributes,
  type Context,
  type AttributeValue as OtelAttributeValue,
  type Link as OtelLink,
  ROOT_CONTEXT,
  type SpanContext,
  SpanStatusCode,
  type Tracer,
  trace,
} from '@opentelemetry/api';
import { MAX_STATUS_MESSAGE_CHARS } from './types.js';

/** Structural mirror of `@earendil-works/pi-telemetry`'s `AttributeValue`. */
export type UpstreamAttributeValue =
  | string
  | number
  | boolean
  | readonly string[]
  | readonly number[]
  | readonly boolean[];

/** Structural mirror of `@earendil-works/pi-telemetry`'s `SpanAttributes`. */
export interface UpstreamSpanAttributes {
  [name: string]: UpstreamAttributeValue | undefined;
}

/** Structural mirror of `@earendil-works/pi-telemetry`'s `TelemetryCarrier`. */
export type UpstreamTelemetryCarrier = Record<string, string>;

/** Structural mirror of `@earendil-works/pi-telemetry`'s `TelemetryPropagation`. */
export interface UpstreamTelemetryPropagation {
  inject(context: UpstreamTelemetryContext): UpstreamTelemetryCarrier | undefined;
  extract(carrier: UpstreamTelemetryCarrier | undefined): UpstreamTelemetryContext;
}

/** Structural mirror of `@earendil-works/pi-telemetry`'s `SpanLink`. */
export interface UpstreamSpanLink {
  context: UpstreamTelemetryContext;
  attributes?: UpstreamSpanAttributes;
}

/** Structural mirror of `@earendil-works/pi-telemetry`'s `SpanOptions`. */
export interface UpstreamSpanOptions {
  name: string;
  attributes?: UpstreamSpanAttributes;
  links?: readonly UpstreamSpanLink[];
}

/** Structural mirror of `@earendil-works/pi-telemetry`'s `SpanStatus`. */
export type UpstreamSpanStatus =
  | { status: 'ok' }
  | {
      status: 'error';
      error?: {
        name: string;
        message: string;
      };
    };

/** Structural mirror of `@earendil-works/pi-telemetry`'s `TelemetryContext`. */
export interface UpstreamTelemetryContext {
  readonly propagation?: UpstreamTelemetryPropagation;
  startSpan<T>(
    options: UpstreamSpanOptions,
    callback: (span: UpstreamTelemetrySpan) => T | Promise<T>,
  ): Promise<T>;
}

/** Structural mirror of `@earendil-works/pi-telemetry`'s `TelemetrySpan`. */
export interface UpstreamTelemetrySpan extends UpstreamTelemetryContext {
  addLink(link: UpstreamSpanLink): void;
  addEvent(name: string, attributes?: UpstreamSpanAttributes): void;
  setAttributes(attributes: UpstreamSpanAttributes): void;
  setStatus(status: UpstreamSpanStatus): void;
}

export interface OtelTelemetryAdapterHooks {
  /** Called right before creating a parentless span so callers can seed a trace ID. */
  beforeStartRootSpan?: () => void;
  /** Sanitize/redact attributes before writing them to OpenTelemetry. */
  sanitizeAttributes?: (attributes: UpstreamSpanAttributes) => Attributes;
  /** Sanitize/redact status error messages before writing them to OpenTelemetry. */
  sanitizeErrorMessage?: (message: string) => string;
  /** Additional attributes applied when a span starts. */
  onSpanStart?: (
    spanName: string,
    startAttributes: Readonly<Record<string, UpstreamAttributeValue>>,
  ) => Attributes | undefined;
  /** Additional span attributes applied when an event is recorded. */
  onSpanEvent?: (
    spanName: string,
    eventName: string,
    eventAttributes: Readonly<Record<string, UpstreamAttributeValue>> | undefined,
    spanAttributes: Readonly<Record<string, UpstreamAttributeValue>>,
  ) => Attributes | undefined;
  /** Additional attributes applied right before a span ends. */
  onSpanEnd?: (
    spanName: string,
    mergedAttributes: Readonly<Record<string, UpstreamAttributeValue>>,
    finalStatus: UpstreamSpanStatus,
  ) => Attributes | undefined;
}

export interface CreateOtelTelemetryContextOptions {
  tracer: Tracer;
  parentContext?: Context;
  hooks?: OtelTelemetryAdapterHooks;
}

const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';

// Keeps span identity attached to contexts/spans without exposing backend internals.
const knownSpanContexts = new WeakMap<UpstreamTelemetryContext, SpanContext>();

export function formatTraceparent(spanContext: SpanContext): string {
  const flags = (spanContext.traceFlags & 0xff).toString(16).padStart(2, '0');
  return `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`;
}

export function parseTraceparent(value: string | undefined): SpanContext | undefined {
  if (typeof value !== 'string') return undefined;
  const match = TRACEPARENT_PATTERN.exec(value);
  if (!match) return undefined;
  const version = match[1]!.toLowerCase();
  const traceId = match[2]!.toLowerCase();
  const spanId = match[3]!.toLowerCase();
  const traceFlags = Number.parseInt(match[4]!, 16);
  if (version === 'ff' || traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) {
    return undefined;
  }
  return {
    traceId,
    spanId,
    traceFlags,
    isRemote: true,
  };
}

function cloneAttributeValue(value: UpstreamAttributeValue): UpstreamAttributeValue {
  if (Array.isArray(value)) {
    return [...value] as UpstreamAttributeValue;
  }
  return value;
}

function copyDefinedAttributes(
  input: UpstreamSpanAttributes | undefined,
): Record<string, UpstreamAttributeValue> {
  const result: Record<string, UpstreamAttributeValue> = {};
  if (!input) return result;
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      result[key] = cloneAttributeValue(value);
    }
  }
  return result;
}

function defaultSanitizeAttributes(attributes: UpstreamSpanAttributes): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined) continue;
    result[key] = Array.isArray(value)
      ? ([...value] as OtelAttributeValue)
      : (value as OtelAttributeValue);
  }
  return result;
}

function cloneStatus(status: UpstreamSpanStatus): UpstreamSpanStatus {
  if (status.status === 'ok') return { status: 'ok' };
  return status.error
    ? { status: 'error', error: { name: status.error.name, message: status.error.message } }
    : { status: 'error' };
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as PromiseLike<T>).then === 'function'
  );
}

function boundErrorMessage(message: string): string {
  return message.length > MAX_STATUS_MESSAGE_CHARS
    ? `${message.slice(0, MAX_STATUS_MESSAGE_CHARS)}... [truncated]`
    : message;
}

function resolveSpanContext(
  context: UpstreamTelemetryContext | undefined,
): SpanContext | undefined {
  if (!context || typeof context !== 'object') return undefined;
  const known = knownSpanContexts.get(context);
  if (known) return known;
  const carrier = context.propagation?.inject(context);
  return parseTraceparent(carrier?.traceparent);
}

/**
 * Create an OpenTelemetry-backed adapter implementing upstream `@earendil-works/pi-telemetry`'s
 * `TelemetryContext` / `TelemetrySpan` contract.
 */
export function createOtelTelemetryContext(
  options: CreateOtelTelemetryContextOptions,
): UpstreamTelemetryContext {
  const { tracer, hooks } = options;
  const rootParentContext = options.parentContext ?? ROOT_CONTEXT;
  const sanitizeAttributes = hooks?.sanitizeAttributes ?? defaultSanitizeAttributes;
  const sanitizeErrorMessage = hooks?.sanitizeErrorMessage ?? boundErrorMessage;

  const propagation: UpstreamTelemetryPropagation = {
    inject(context: UpstreamTelemetryContext): UpstreamTelemetryCarrier | undefined {
      const spanContext = knownSpanContexts.get(context);
      if (!spanContext) return undefined;
      return { traceparent: formatTraceparent(spanContext) };
    },
    extract(carrier: UpstreamTelemetryCarrier | undefined): UpstreamTelemetryContext {
      const parsed =
        carrier && typeof carrier === 'object' && !Array.isArray(carrier)
          ? parseTraceparent(carrier.traceparent)
          : undefined;
      if (!parsed) {
        return createBoundContext(ROOT_CONTEXT, undefined);
      }
      return createBoundContext(trace.setSpanContext(ROOT_CONTEXT, parsed), parsed);
    },
  };

  const inertSpan: UpstreamTelemetrySpan = {
    propagation,
    addLink() {},
    addEvent() {},
    setAttributes() {},
    setStatus() {},
    startSpan<T>(
      _spanOptions: UpstreamSpanOptions,
      callback: (span: UpstreamTelemetrySpan) => T | Promise<T>,
    ): Promise<T> {
      try {
        const result = callback(inertSpan);
        return isPromiseLike(result) ? result : Promise.resolve(result);
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };

  function toOtelLinks(links: readonly UpstreamSpanLink[] | undefined): OtelLink[] {
    if (!links?.length) return [];
    const otelLinks: OtelLink[] = [];
    for (const link of links) {
      const targetContext = resolveSpanContext(link.context);
      if (!targetContext) continue;
      const attrs = link.attributes
        ? sanitizeAttributes(copyDefinedAttributes(link.attributes))
        : undefined;
      otelLinks.push({
        context: targetContext,
        ...(attrs && Object.keys(attrs).length > 0 ? { attributes: attrs } : {}),
      });
    }
    return otelLinks;
  }

  function startOtelSpan<T>(
    parentOtelContext: Context,
    hasParentSpan: boolean,
    spanOptions: UpstreamSpanOptions,
    callback: (span: UpstreamTelemetrySpan) => T | Promise<T>,
  ): Promise<T> {
    const mergedAttributes = copyDefinedAttributes(spanOptions.attributes);
    const sanitizedStart = sanitizeAttributes(mergedAttributes);
    const enrichedStart = hooks?.onSpanStart?.(spanOptions.name, mergedAttributes);
    const startAttributes: Attributes = enrichedStart
      ? { ...sanitizedStart, ...enrichedStart }
      : sanitizedStart;
    const links = toOtelLinks(spanOptions.links);

    if (!hasParentSpan) {
      hooks?.beforeStartRootSpan?.();
    }
    const otelSpan = tracer.startSpan(
      spanOptions.name,
      {
        attributes: startAttributes,
        ...(links.length > 0 ? { links } : {}),
      },
      parentOtelContext,
    );
    const spanContext = otelSpan.spanContext();
    const childParentContext = trace.setSpanContext(ROOT_CONTEXT, spanContext);

    let settled = false;
    let explicitStatus: UpstreamSpanStatus | undefined;

    const span: UpstreamTelemetrySpan = {
      propagation,
      addLink(link: UpstreamSpanLink) {
        if (settled) return;
        const targetContext = resolveSpanContext(link.context);
        if (!targetContext) return;
        const attrs = link.attributes
          ? sanitizeAttributes(copyDefinedAttributes(link.attributes))
          : undefined;
        otelSpan.addLink({
          context: targetContext,
          ...(attrs && Object.keys(attrs).length > 0 ? { attributes: attrs } : {}),
        });
      },
      addEvent(name: string, attributes?: UpstreamSpanAttributes) {
        if (settled) return;
        const defined = attributes ? copyDefinedAttributes(attributes) : undefined;
        const sanitized = defined ? sanitizeAttributes(defined) : undefined;
        if (sanitized && Object.keys(sanitized).length > 0) {
          otelSpan.addEvent(name, sanitized);
        } else {
          otelSpan.addEvent(name);
        }
        const extra = hooks?.onSpanEvent?.(spanOptions.name, name, defined, mergedAttributes);
        if (extra && Object.keys(extra).length > 0) {
          otelSpan.setAttributes(extra);
        }
      },
      setAttributes(attributes: UpstreamSpanAttributes) {
        if (settled) return;
        const defined = copyDefinedAttributes(attributes);
        if (Object.keys(defined).length === 0) return;
        Object.assign(mergedAttributes, defined);
        const sanitized = sanitizeAttributes(defined);
        if (Object.keys(sanitized).length > 0) {
          otelSpan.setAttributes(sanitized);
        }
      },
      setStatus(status: UpstreamSpanStatus) {
        if (settled) return;
        explicitStatus = cloneStatus(status);
      },
      startSpan<R>(
        childOptions: UpstreamSpanOptions,
        childCallback: (childSpan: UpstreamTelemetrySpan) => R | Promise<R>,
      ): Promise<R> {
        if (settled) {
          return inertSpan.startSpan(childOptions, childCallback);
        }
        return startOtelSpan(childParentContext, true, childOptions, childCallback);
      },
    };
    knownSpanContexts.set(span, spanContext);

    function finish(failed: boolean, thrownError?: unknown): void {
      if (settled) return;
      settled = true;
      const finalStatus: UpstreamSpanStatus =
        explicitStatus ??
        (failed
          ? {
              status: 'error',
              error: {
                name: thrownError instanceof Error ? thrownError.name : 'Error',
                message:
                  thrownError instanceof Error
                    ? thrownError.message
                    : thrownError === undefined
                      ? ''
                      : String(thrownError),
              },
            }
          : { status: 'ok' });

      try {
        try {
          const extraEnd = hooks?.onSpanEnd?.(spanOptions.name, mergedAttributes, finalStatus);
          if (extraEnd && Object.keys(extraEnd).length > 0) {
            otelSpan.setAttributes(extraEnd);
          }
        } catch {
          // Enrichment hook failures must never replace the callback outcome or prevent span.end().
        }

        if (finalStatus.status === 'ok') {
          otelSpan.setStatus({ code: SpanStatusCode.OK });
        } else {
          const errorName = finalStatus.error?.name;
          const rawMessage = finalStatus.error?.message;
          const sanitizedMessage =
            rawMessage !== undefined && rawMessage.length > 0
              ? sanitizeErrorMessage(rawMessage)
              : undefined;
          if (errorName) {
            otelSpan.setAttribute('error.type', sanitizeErrorMessage(errorName));
          }
          otelSpan.setStatus({
            code: SpanStatusCode.ERROR,
            ...(sanitizedMessage ? { message: sanitizedMessage } : {}),
          });
        }
      } finally {
        otelSpan.end();
      }
    }

    let result: T | Promise<T>;
    try {
      result = callback(span);
    } catch (error) {
      finish(true, error);
      return Promise.reject(error);
    }

    if (isPromiseLike(result)) {
      return result.then(
        (value) => {
          finish(false);
          return value;
        },
        (error) => {
          finish(true, error);
          throw error;
        },
      );
    }

    finish(false);
    return Promise.resolve(result);
  }

  function createBoundContext(
    parentOtelContext: Context,
    spanContext: SpanContext | undefined,
  ): UpstreamTelemetryContext {
    const bound: UpstreamTelemetryContext = {
      propagation,
      startSpan<T>(
        spanOptions: UpstreamSpanOptions,
        callback: (span: UpstreamTelemetrySpan) => T | Promise<T>,
      ): Promise<T> {
        return startOtelSpan(parentOtelContext, spanContext !== undefined, spanOptions, callback);
      },
    };
    if (spanContext) {
      knownSpanContexts.set(bound, spanContext);
    }
    return bound;
  }

  const rootSpanContext = trace.getSpanContext(rootParentContext);
  return createBoundContext(rootParentContext, rootSpanContext);
}

/**
 * Create a read-only parent `TelemetrySpan` handle backed by an existing OpenTelemetry parent
 * context (such as an active `chat-turn` or `tool` span). Passing this handle as
 * `options.telemetry` to `pi-ai` attaches child `pi.ai.request` spans directly under that parent
 * without letting callers mutate the enclosing span.
 */
export function createOtelParentTelemetrySpan(
  options: CreateOtelTelemetryContextOptions,
): UpstreamTelemetrySpan {
  const base = createOtelTelemetryContext(options);
  const anchor: UpstreamTelemetrySpan = {
    ...(base.propagation ? { propagation: base.propagation } : {}),
    addLink() {},
    addEvent() {},
    setAttributes() {},
    setStatus() {},
    startSpan: base.startSpan.bind(base),
  };
  const spanContext = trace.getSpanContext(options.parentContext ?? ROOT_CONTEXT);
  if (spanContext) {
    knownSpanContexts.set(anchor, spanContext);
  }
  return anchor;
}
