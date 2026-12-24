import type { JsonObject, JsonValue } from '@earendil-works/pi-ai';

export type ErrorCategory =
  | 'timeout'
  | 'cancelled'
  | 'http_error'
  | 'network_error'
  | 'request_failed'
  | 'configuration_error'
  | 'invalid_request'
  | 'invalid_response';
export interface ErrorClassification {
  errorCategory: ErrorCategory;
  httpStatus?: number;
}

/** Only allowlisted categories and numeric HTTP statuses cross the error boundary. */
export function classifyError(error: unknown): ErrorClassification {
  let value = error;
  let fallback: ErrorCategory = 'request_failed';
  for (let depth = 0; depth < 4 && value instanceof Error; depth++, value = value.cause) {
    const tagged = value as Error & Partial<ErrorClassification>;
    if (
      [
        'timeout',
        'cancelled',
        'http_error',
        'network_error',
        'request_failed',
        'configuration_error',
        'invalid_request',
        'invalid_response',
      ].includes(tagged.errorCategory ?? '')
    ) {
      return {
        errorCategory: tagged.errorCategory!,
        ...(typeof tagged.httpStatus === 'number' &&
        Number.isInteger(tagged.httpStatus) &&
        tagged.httpStatus >= 400 &&
        tagged.httpStatus < 600
          ? { httpStatus: tagged.httpStatus }
          : {}),
      };
    }
    const code = (value as NodeJS.ErrnoException).code;
    if (
      value.name === 'TimeoutError' ||
      (code as unknown) === -32001 ||
      [
        'ETIMEDOUT',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_HEADERS_TIMEOUT',
        'UND_ERR_BODY_TIMEOUT',
      ].includes(code ?? '')
    )
      return { errorCategory: 'timeout' };
    if (value.name === 'AbortError') fallback = 'cancelled';
    const status =
      (value as Error & { status?: unknown; statusCode?: unknown }).status ??
      (value as Error & { statusCode?: unknown }).statusCode;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600) {
      return { errorCategory: 'http_error', httpStatus: status };
    }
    const message = typeof value.message === 'string' ? value.message.slice(0, 1024) : '';
    // Providers can serialize exceptions before Agent sees them; retain only recognizable categories.
    if (
      /^(?:Error:\s*)?(?:TimeoutError\b|Timed out\b|Navigation timeout of \d+ ms exceeded\b|(?:the )?(?:request|operation|connection) (?:was )?(?:timed out|aborted due to timeout)\b)/i.test(
        message,
      )
    )
      return { errorCategory: 'timeout' };
    if (
      /^(?:Error:\s*)?(?:AbortError\b|(?:(?:the|this) )?(?:request|operation) (?:was )?(?:aborted|cancelled|canceled)\b)/i.test(
        message,
      )
    )
      fallback = 'cancelled';
    const httpStatus = Number(
      message.match(/(?:^|HTTP[ :]+|API error[ :]+)([45]\d{2})\b/)?.[1] ??
        message.match(/^Mem0 request failed \(([45]\d{2})\)\.$/)?.[1],
    );
    if (httpStatus) return { errorCategory: 'http_error', httpStatus };
    if (
      ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(
        code ?? '',
      )
    )
      return { errorCategory: 'network_error' };
  }
  return { errorCategory: fallback };
}

const LOCAL_ERROR_PREFIX =
  '(?:(?:Connection error\\.?|fetch failed)(?::\\s*|\\s+))*(?:(?:TypeError|Error)(?:\\s*\\[[A-Z0-9_]+\\])?:\\s*)?';

const LOCAL_INVALID_HEADER_ERROR = new RegExp(
  `^${LOCAL_ERROR_PREFIX}(?:Headers\\.(?:append|set):[\\s\\S]*invalid header value|Invalid character in header content)`,
  'i',
);

const LOCAL_URL_CREDENTIALS_ERROR = new RegExp(
  `^${LOCAL_ERROR_PREFIX}(?:Request cannot be constructed from a URL that includes credentials\\b|Failed to parse URL from [a-z][a-z0-9+.-]*:\\/\\/[^/\\r\\n]*@)`,
  'i',
);

const SAFE_INVALID_HEADER_CAUSE =
  'Invalid HTTP request header value (check configured API key or custom headers for line breaks or control characters).';

const SAFE_URL_CREDENTIALS_CAUSE =
  'Invalid provider baseUrl: URL must not contain embedded username or password credentials.';

/** Bound a string to at most `maxBytes` UTF-8 bytes without splitting Unicode code points. */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let bytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (bytes + charBytes > maxBytes) break;
    out += char;
    bytes += charBytes;
  }
  return out;
}

function hasExplicitHttpResponse(error: unknown): boolean {
  let value = error;
  for (let depth = 0; depth < 4 && value !== undefined; depth++) {
    if (!value || typeof value !== 'object') break;
    const record = value as Record<string, unknown>;
    if (record.errorCategory === 'http_error') return true;
    const status = record.status ?? record.statusCode ?? record.httpStatus;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600) {
      return true;
    }
    value = value instanceof Error ? value.cause : undefined;
  }
  return false;
}

function sanitizeLocalCredentialError(message: string, isHttpResponse = false): string {
  if (isHttpResponse) return message;
  const trimmed = message.trim();
  if (LOCAL_INVALID_HEADER_ERROR.test(trimmed)) {
    return SAFE_INVALID_HEADER_CAUSE;
  }
  if (LOCAL_URL_CREDENTIALS_ERROR.test(trimmed)) {
    return SAFE_URL_CREDENTIALS_CAUSE;
  }
  return message;
}

export function extractErrorCause(error: unknown, limit = 4096): string | undefined {
  const isHttpResponse = hasExplicitHttpResponse(error);
  if (error instanceof SafeToolError) {
    return error.upstreamMessage
      ? truncateUtf8Bytes(
          sanitizeLocalCredentialError(error.upstreamMessage, isHttpResponse),
          limit,
        )
      : undefined;
  }
  if (error instanceof Error) {
    let value: unknown = error;
    for (let depth = 0; depth < 4 && value !== undefined; depth++) {
      if (value instanceof SafeToolError) {
        return value.upstreamMessage
          ? truncateUtf8Bytes(
              sanitizeLocalCredentialError(value.upstreamMessage, isHttpResponse),
              limit,
            )
          : undefined;
      }
      if (value instanceof Error) {
        const stderr =
          'stderr' in value && typeof value.stderr === 'string' ? value.stderr.trim() : '';
        const rawMsg = typeof value.message === 'string' ? value.message.trim() : '';
        const msg = rawMsg ? sanitizeLocalCredentialError(rawMsg, isHttpResponse) : '';
        if (stderr && !msg.includes(stderr)) {
          const combined = msg ? `${msg}: ${stderr}` : stderr;
          return truncateUtf8Bytes(combined, limit);
        }
        if (msg) return truncateUtf8Bytes(msg, limit);
        value = value.cause;
        continue;
      }
      if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed
          ? truncateUtf8Bytes(sanitizeLocalCredentialError(trimmed, isHttpResponse), limit)
          : undefined;
      }
      break;
    }
    return undefined;
  }
  if (typeof error === 'string') {
    const trimmed = error.trim();
    return trimmed
      ? truncateUtf8Bytes(sanitizeLocalCredentialError(trimmed, isHttpResponse), limit)
      : undefined;
  }
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const text =
      typeof record.message === 'string'
        ? record.message.trim()
        : typeof record.error === 'string'
          ? record.error.trim()
          : '';
    return text
      ? truncateUtf8Bytes(sanitizeLocalCredentialError(text, isHttpResponse), limit)
      : undefined;
  }
  return undefined;
}

export function extractMcpErrorText(
  result: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  },
  limit = 4096,
): string | undefined {
  const parts: string[] = [];
  let remainingBytes = limit;
  for (const item of result.content ?? []) {
    if (item.type !== 'text' || !item.text || remainingBytes <= 0) continue;
    const chunk = truncateUtf8Bytes(item.text.trim(), remainingBytes);
    if (!chunk) continue;
    parts.push(chunk);
    remainingBytes -= Buffer.byteLength(chunk, 'utf8') + 1;
  }
  const joined = parts.join('\n').trim();
  if (joined) return truncateUtf8Bytes(joined, limit);

  const sc = result.structuredContent;
  if (!sc || typeof sc !== 'object') return undefined;
  for (const candidate of [sc.refusal, sc.error]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return truncateUtf8Bytes(candidate.trim(), limit);
    }
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const rec = candidate as Record<string, unknown>;
      if (typeof rec.message === 'string' && rec.message.trim()) {
        const code = typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim() : undefined;
        return truncateUtf8Bytes(
          code ? `${code}: ${rec.message.trim()}` : rec.message.trim(),
          limit,
        );
      }
    }
  }
  if (typeof sc.errorMessage === 'string' && sc.errorMessage.trim()) {
    return truncateUtf8Bytes(sc.errorMessage.trim(), limit);
  }
  if (typeof sc.message === 'string' && sc.message.trim()) {
    return truncateUtf8Bytes(sc.message.trim(), limit);
  }
  return undefined;
}

export function describeMcpError(
  operation: string,
  result: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  },
  recoveryHint?: string,
) {
  const message = extractMcpErrorText(result) ?? '';
  return describeToolError(
    operation,
    Object.assign(new Error(message), {
      errorCategory: result.structuredContent?.errorCategory,
      httpStatus: result.structuredContent?.httpStatus,
      status: result.structuredContent?.httpStatus,
    }),
    recoveryHint,
  );
}

export function describeToolError(operation: string, error: unknown, recoveryHint?: string) {
  const classification = classifyError(error);
  if (error instanceof SafeToolError) {
    return {
      error: error.message,
      ...classification,
      ...(error.upstreamMessage ? { cause: error.upstreamMessage } : {}),
    };
  }
  const { errorCategory, httpStatus } = classification;
  const reason =
    errorCategory === 'timeout'
      ? 'timed out'
      : errorCategory === 'cancelled'
        ? 'was cancelled'
        : errorCategory === 'network_error'
          ? 'failed because of a network error'
          : `failed${httpStatus ? ` (HTTP ${httpStatus})` : ''}`;
  const hint =
    recoveryHint ??
    (httpStatus === 401 || httpStatus === 403
      ? 'Check the provider credentials and permissions.'
      : httpStatus === 429
        ? 'Rate limited; wait before retrying.'
        : 'Check provider availability and the request before retrying.');
  const wrapped = `${operation} ${reason}. ${hint}`;
  const cause = extractErrorCause(error);
  return {
    error: wrapped,
    ...classification,
    ...(cause && cause !== wrapped ? { cause } : {}),
  };
}

/** A thin error wrapper that retains classification alongside the bounded upstream message. */
export class SafeToolError extends Error implements ErrorClassification {
  readonly errorCategory: ErrorCategory;
  readonly httpStatus?: number;
  readonly upstreamMessage?: string;
  constructor(operation: string, error: unknown, recoveryHint?: string) {
    const failure = describeToolError(operation, error, recoveryHint);
    super(failure.error, error instanceof Error ? { cause: error } : undefined);
    this.name = 'SafeToolError';
    this.errorCategory = failure.errorCategory;
    if (failure.httpStatus) this.httpStatus = failure.httpStatus;
    if (failure.cause) this.upstreamMessage = failure.cause;
  }
}

/** Validation error carrying a direct actionable message without an upstream cause. */
export class ValidationError extends SafeToolError {
  override readonly errorCategory: 'configuration_error' | 'invalid_request' | 'invalid_response';
  constructor(message: string, category: ValidationError['errorCategory'] = 'invalid_request') {
    super('Validation', undefined);
    this.name = 'ValidationError';
    this.message = message;
    this.errorCategory = category;
  }
}

/** Wrap an Agent terminal error message while retaining the original upstream error text. */
export function modelResponseError(
  operation: string,
  message: { stopReason?: string; errorMessage?: string },
  recoveryHint?: string,
): SafeToolError {
  const sanitized = message.errorMessage ? sanitizeLocalCredentialError(message.errorMessage) : '';
  const error = new Error(sanitized ? truncateUtf8Bytes(sanitized, 4096) : '');
  if (message.stopReason === 'aborted') error.name = 'AbortError';
  return new SafeToolError(operation, error, recoveryHint);
}

/** Keep verified transport metadata and captured diagnostic text before a provider serializes its exception. */
export function createModelErrorCapture() {
  let failure: ErrorClassification | undefined;
  let capturedCause: string | undefined;
  const record = (error: unknown) => {
    const classified = classifyError(error);
    if (classified.errorCategory !== 'request_failed') failure = { ...failure, ...classified };
    const cause = extractErrorCause(error);
    if (cause) capturedCause = cause;
  };
  return {
    run<T>(request: () => T): T {
      failure = undefined;
      capturedCause = undefined;
      try {
        return request();
      } catch (error) {
        record(error);
        throw error;
      }
    },
    fetchOptions(api: unknown, fetchImpl: typeof globalThis.fetch = globalThis.fetch) {
      // These SDKs reject or ignore custom fetch; leave their transport unchanged. Pi passes a
      // virtual model's fetch to the model it routes to, which may be one of them.
      if (
        typeof api !== 'string' ||
        ['google-generative-ai', 'google-vertex', 'bedrock-converse-stream', 'pi-virtual'].includes(
          api,
        )
      )
        return {};
      return {
        fetch: async (...args: Parameters<typeof globalThis.fetch>) => {
          failure = undefined;
          capturedCause = undefined;
          try {
            const response = await fetchImpl(...args);
            failure =
              response.status >= 400 && response.status < 600
                ? { errorCategory: 'http_error', httpStatus: response.status }
                : undefined;
            return captureResponseBody(response, record);
          } catch (error) {
            record(error);
            throw error;
          }
        },
      };
    },
    error(
      operation: string,
      message: { stopReason?: string; errorMessage?: string },
      recoveryHint?: string,
    ): SafeToolError {
      const surviving = modelResponseError(operation, message, recoveryHint);
      const rawMessage = message.errorMessage?.trim() ?? '';
      if (
        failure &&
        (failure.errorCategory === 'timeout' || surviving.errorCategory === 'request_failed')
      ) {
        const isHttpFailure = failure.errorCategory === 'http_error';
        const preferredCause =
          capturedCause || sanitizeLocalCredentialError(rawMessage, isHttpFailure);
        return new SafeToolError(
          operation,
          Object.assign(new Error(truncateUtf8Bytes(preferredCause, 4096)), failure),
          recoveryHint,
        );
      }
      if (surviving.errorCategory === 'request_failed' && capturedCause) {
        return new SafeToolError(
          operation,
          Object.assign(new Error(truncateUtf8Bytes(capturedCause, 4096)), {
            errorCategory: 'request_failed' as const,
          }),
          recoveryHint,
        );
      }
      if (!surviving.upstreamMessage && capturedCause) {
        return new SafeToolError(
          operation,
          Object.assign(new Error(truncateUtf8Bytes(capturedCause, 4096)), {
            errorCategory: surviving.errorCategory,
            ...(surviving.httpStatus ? { httpStatus: surviving.httpStatus } : {}),
          }),
          recoveryHint,
        );
      }
      return surviving;
    },
  };
}

function captureResponseBody(response: Response, record: (error: unknown) => void): Response {
  if (!response.body || response.status < 200) return response;
  const reader = response.body.getReader();
  let stopped = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (stopped) return;
        if (chunk.done) {
          stopped = true;
          controller.close();
          reader.releaseLock();
        } else controller.enqueue(chunk.value);
      } catch (error) {
        if (stopped) return;
        stopped = true;
        record(error);
        controller.error(error);
        reader.releaseLock();
      }
    },
    async cancel(reason) {
      stopped = true;
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    },
  });
  const wrapped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  const preserveMetadata = (target: Response): Response => {
    Object.defineProperties(target, {
      url: { value: response.url },
      redirected: { value: response.redirected },
      type: { value: response.type },
      clone: { value: () => preserveMetadata(Response.prototype.clone.call(target)) },
    });
    return target;
  };
  return preserveMetadata(wrapped);
}

export type AgentToolError = {
  code: string;
  message: string;
  cause?: { message: string; source?: string; code?: string };
  recovery?: string;
};

/** Preserve provider-supplied details separately from the operation's diagnostic. */
export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly upstream: NonNullable<AgentToolError['cause']>,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

export const agentToolErrorSchema = {
  type: 'object',
  required: ['code', 'message'],
  properties: {
    code: { type: 'string' },
    message: { type: 'string' },
    cause: {
      type: 'object',
      required: ['message'],
      properties: {
        message: { type: 'string' },
        source: { type: 'string' },
        code: { type: 'string' },
      },
    },
    recovery: { type: 'string' },
  },
} as const;

function errorLine(text: string, limit = 2048): string {
  return truncateUtf8Bytes(text.replace(/[\r\n]+/g, ' ').trim(), limit).trim();
}

/** Format a tool error using the unified agent-facing error contract. */
export function agentToolErrorResult(error: AgentToolError) {
  const safe: AgentToolError = {
    code: /^[a-z0-9_]{1,128}$/i.test(error.code) ? error.code : 'tool_failed',
    message: errorLine(error.message) || 'Tool operation failed.',
    ...(error.cause?.message && errorLine(error.cause.message, 4096)
      ? {
          cause: {
            message: errorLine(error.cause.message, 4096),
            ...(error.cause.source ? { source: errorLine(error.cause.source, 128) } : {}),
            ...(error.cause.code ? { code: errorLine(error.cause.code, 128) } : {}),
          },
        }
      : {}),
    ...(error.recovery ? { recovery: errorLine(error.recovery) } : {}),
  };
  const lines = [`[${safe.code}] ${safe.message}`];
  if (safe.cause) {
    const source = safe.cause.source ? ` (${safe.cause.source})` : '';
    lines.push(`Cause${source}: ${safe.cause.message}`);
  }
  if (safe.recovery) lines.push(`Recovery: ${safe.recovery}`);
  return {
    content: [{ type: 'text' as const, text: lines.join('\n') }],
    structuredContent: { error: safe },
    isError: true as const,
  };
}

type ToolResult = {
  content: Array<{ type: string; text?: string }>;
  details?: unknown;
  structuredContent?: JsonValue;
  isError?: boolean;
};

/** Apply the agent error format at registration. CLI results and UI details may have other contracts. */
export function withAgentToolErrors<Args extends unknown[], Result extends ToolResult>(
  tool: { name: string; execute(...args: Args): Promise<Result> },
  host: object | undefined,
  packageName: string,
  recoveryHint?: string,
) {
  // Pi 0.99 introduced both this extension API and resolved tool-error support.
  // Check the running host because an extension can resolve a different peer version.
  const legacy =
    host !== undefined &&
    !('registerMcpServer' in host && typeof host.registerMcpServer === 'function');
  return async (...args: Args) => {
    let result:
      | Result
      | (ReturnType<typeof agentToolErrorResult> & {
          details: undefined;
          structuredContent: JsonObject;
        });
    try {
      result = await tool.execute(...args);
    } catch (error) {
      if ((args[2] as AbortSignal | undefined)?.aborted) {
        throw new DOMException('[cancelled] The tool call was cancelled.', 'AbortError');
      }
      const failure = describeToolError(tool.name, error, recoveryHint);
      const status = failure.httpStatus ? `, HTTP ${failure.httpStatus}` : '';
      console.error(
        `[${packageName}] ${tool.name} failed (category=${failure.errorCategory}${status})`,
      );
      const cause =
        error instanceof UpstreamError
          ? error.upstream
          : failure.cause
            ? { message: failure.cause }
            : undefined;
      const formatted = agentToolErrorResult({
        code:
          failure.errorCategory === 'request_failed'
            ? `${tool.name}_failed`
            : failure.errorCategory,
        message: failure.error,
        ...(cause ? { cause } : {}),
      });
      result = {
        ...formatted,
        details: undefined,
        structuredContent: {
          ...formatted.structuredContent,
          errorCategory: failure.errorCategory,
          ...(failure.httpStatus ? { httpStatus: failure.httpStatus } : {}),
          truncated: false,
        },
      };
    }
    if (!result.isError) return result;
    const structured = result.structuredContent;
    const data =
      structured && typeof structured === 'object' && !Array.isArray(structured)
        ? (structured as JsonObject)
        : undefined;
    const error = data?.error;
    let formatted: ReturnType<typeof agentToolErrorResult>;
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      typeof error.code === 'string' &&
      'message' in error &&
      typeof error.message === 'string'
    ) {
      formatted = agentToolErrorResult(error as AgentToolError);
    } else {
      const fields = data ?? (result.details as Record<string, unknown> | undefined);
      const text = result.content.find((item) => item.type === 'text')?.text;
      const category = fields?.errorCategory;
      const rawCause =
        typeof fields?.cause === 'string' && fields.cause.trim() ? fields.cause.trim() : undefined;
      formatted = agentToolErrorResult({
        code:
          typeof category === 'string' && category !== 'request_failed'
            ? category
            : `${tool.name}_failed`,
        message: typeof error === 'string' ? error : text || 'Tool operation failed.',
        ...(rawCause ? { cause: { message: rawCause } } : {}),
      });
    }
    if (legacy) throw new Error(formatted.content[0]!.text);
    const { cause: _rawCause, ...restData } = (data ?? {}) as Record<string, unknown>;
    return {
      ...result,
      ...formatted,
      structuredContent: { ...restData, ...formatted.structuredContent },
    };
  };
}
