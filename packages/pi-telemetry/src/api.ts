import type {
  JsonValue,
  RuntimeLifecycleEvent,
  RuntimeLlmGenerationEvent,
  RuntimeToolEvent,
} from '@amaster.ai/pi-shared';
import type {
  UpstreamAttributeValue,
  UpstreamSpanAttributes,
  UpstreamSpanLink,
  UpstreamSpanOptions,
  UpstreamSpanStatus,
  UpstreamTelemetryCarrier,
  UpstreamTelemetryContext,
  UpstreamTelemetryPropagation,
  UpstreamTelemetrySpan,
} from './otel/telemetry-adapter.js';

export type {
  UpstreamAttributeValue,
  UpstreamSpanAttributes,
  UpstreamSpanLink,
  UpstreamSpanOptions,
  UpstreamSpanStatus,
  UpstreamTelemetryCarrier,
  UpstreamTelemetryContext,
  UpstreamTelemetryPropagation,
  UpstreamTelemetrySpan,
};

export interface TelemetrySpanLookupOptions {
  sessionId: string;
  parentSessionId?: string;
  parentToolCallId?: string;
  traceId?: string;
  taskRunId?: string;
  producer?: string;
  operation?: string;
}

export type RuntimeLlmStreamEvent = Omit<
  RuntimeLlmGenerationEvent,
  'status' | 'model' | 'output' | 'usage' | 'responseId' | 'stopReason' | 'error'
> & {
  streamEvents: JsonValue[];
  error?: string;
};

export type RuntimeTelemetryEvent = (
  | RuntimeLifecycleEvent
  | RuntimeToolEvent
  | RuntimeLlmGenerationEvent
  | RuntimeLlmStreamEvent
) & {
  contextMetadata?: Record<string, JsonValue>;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
};

export interface RuntimeEventExporter {
  publish(event: RuntimeTelemetryEvent): Promise<void>;
  flush?(): Promise<void>;
  close?(): Promise<void>;
  getStatus?(): { enabled: boolean; state: string; error?: string };
  /** Telemetry-only environment overrides for one child launch; merge with the caller environment. */
  setContext?(context: TelemetryRequestContext): void;
  getToolContext?(sessionId: string, toolCallId: string): Record<string, string> | undefined;
  getTelemetrySpan?(options: TelemetrySpanLookupOptions): UpstreamTelemetrySpan | undefined;
}

export type TelemetryEnvironment = Record<string, string | undefined>;

export type TelemetryRedactor = (event: RuntimeTelemetryEvent) => RuntimeTelemetryEvent | undefined;

/** Producer events for model calls outside the main agent provider loop. */
export type TelemetryAuxiliaryEvent = Omit<
  RuntimeLlmGenerationEvent,
  'id' | 'traceId' | 'sessionId' | 'conversationId' | 'source'
> & {
  source: 'compaction' | 'branch_summary' | 'tool';
};

export type TelemetryRequestContext = {
  userId?: string;
  traceName?: string;
  tags?: string[];
  metadata?: Record<string, JsonValue>;
  traceparent?: string;
};

export type RuntimeTelemetryOptions = {
  serviceName?: string | undefined;
  serviceVersion?: string | undefined;
  includePayloads?: boolean;
  maxAttributeBytes?: number;
  previewBytes?: number;
  mediaUploadEnabled?: boolean;
  userId?: string;
  environment?: string;
  release?: string;
  tags?: string[];
  traceName?: string;
  redactFields?: string[];
  redactEvent?: TelemetryRedactor | undefined;
  maskingSecrets?: readonly string[];
};

// Programmatic consumers can use exporters without installing the optional Pi host.
export { CompositeRuntimeEventExporter, NoopRuntimeEventExporter } from './exporters.js';

export { default } from './extension.js';
