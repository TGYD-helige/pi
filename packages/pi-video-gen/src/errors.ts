import {
  classifyError,
  describeToolError,
  extractErrorCause,
  readErrorBodyText,
  SafeToolError,
} from '@amaster.ai/pi-shared';
import { PROVIDERS } from './registry.js';
import type { VideoApiStyle } from './types.js';

/**
 * Structured error wrapper for pi-video-gen. Carries an actionable summary
 * (`message`), a terse `logSummary` for stderr, and retains the bounded
 * upstream cause (`upstreamMessage`) when an underlying provider or transport
 * error triggered the failure.
 */
export class VideoGenError extends SafeToolError {
  readonly logSummary: string;
  constructor(message: string, logSummary: string, cause?: unknown) {
    super('Media operation', cause);
    this.message = message;
    this.name = 'VideoGenError';
    this.logSummary = logSummary.split(/[\r\n]/, 1)[0] || 'video generation failed';
  }
}

/**
 * Marker for "the submit may (or may not) have created a paid remote task".
 * Render orchestration must NOT auto-resubmit on this — the shot is parked in
 * an `ambiguous` state until the user confirms the provider side is clean.
 */
export class AmbiguousSubmitError extends VideoGenError {
  constructor(message: string, logSummary: string, cause?: unknown) {
    super(message, logSummary, cause);
    if (this.errorCategory === 'timeout') this.message = `The request timed out. ${message}`;
  }
}

export class CancelledError extends VideoGenError {
  constructor() {
    super('Cancelled.', 'cancelled', new DOMException('Cancelled', 'AbortError'));
  }
}

/** Marker for inspect failures that are safe and useful to retry locally. */
export class RetryableProviderError extends VideoGenError {}

/** Marker for a remote task that reached a definitive terminal failure. */
export class RemoteTaskFailedError extends VideoGenError {
  readonly providerMessage: string;
  constructor(message: string, logSummary: string, providerMessage: string) {
    super(message, logSummary, providerMessage ? new Error(providerMessage) : undefined);
    this.providerMessage = providerMessage;
  }
}

export class RemoteTaskCancelledError extends RemoteTaskFailedError {
  constructor() {
    super('The remote video task was cancelled.', 'poll: task cancelled', 'cancelled remotely');
  }
}

/** Marker for a persisted task handle the provider definitively cannot find. */
export class RemoteTaskNotFoundError extends VideoGenError {
  static unavailable(style: VideoApiStyle) {
    return new RemoteTaskNotFoundError(
      'The task is unknown or expired. Verify the task ID in the provider console before retrying.',
      `${style} inspect: task unknown or expired`,
    );
  }
}

export function toLogSummary(error: unknown): string {
  if (error instanceof VideoGenError) return error.logSummary;
  return error instanceof Error ? 'unexpected error' : 'unexpected non-error throw';
}

export function errorMessageForUser(error: unknown): string {
  if (error instanceof VideoGenError) return error.message;
  const failure = describeToolError(
    'Video generation',
    error,
    'Inspect the saved job and provider task before retrying; do not submit another generation automatically.',
  );
  return failure.cause ? `${failure.error} Cause: ${failure.cause}` : failure.error;
}

/**
 * Reduce a URL to `scheme://host/path`, dropping the query (where signed
 * credentials live), the fragment, and any userinfo.
 */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '<url>';
  }
}

/** Return a filename without leaking POSIX or Windows parent directories. */
export function safeBasename(path: string): string {
  return path.split(/[\\/]/).pop() || 'file';
}

export function providerLabel(style: VideoApiStyle): string {
  return PROVIDERS[style].label;
}

/** Missing-API-key error naming the exact settings path / env var to fix. */
export function missingKeyError(
  style: VideoApiStyle,
  apiKeyPath = `pi-video-gen.providers.${style}.apiKey`,
): VideoGenError {
  return new VideoGenError(
    `No API key configured for ${providerLabel(style)}. Set "${apiKeyPath}" in global or agent-dir Pi settings — "${`$\{${style.toUpperCase()}_API_KEY}`}" interpolation is supported — then retry.`,
    `${providerLabel(style)}: missing api key`,
  );
}

/** HTTP status error that retains the bounded provider response body when available. */
export function httpStatusError(
  style: VideoApiStyle,
  action: string,
  status: number,
  bodyText?: string,
): VideoGenError {
  const hint =
    status === 401 || status === 403
      ? ' Check the API key.'
      : status === 429
        ? ' Rate limited — lower concurrency or wait.'
        : '';
  const ErrorType =
    action === 'inspect' && status === 404
      ? RemoteTaskNotFoundError
      : status === 429 || status >= 500
        ? RetryableProviderError
        : VideoGenError;
  return new ErrorType(
    `${providerLabel(style)} ${action} failed with HTTP ${status}.${hint}`,
    `${providerLabel(style)} ${action} HTTP ${status}`,
    Object.assign(new Error(bodyText ?? ''), { status }),
  );
}

/** Read a bounded error response body and throw the corresponding HTTP status error. */
export async function throwHttpStatusError(
  res: Response,
  style: VideoApiStyle,
  action: string,
): Promise<never> {
  const bodyText = await readErrorBodyText(res, 4096);
  throw httpStatusError(style, action, res.status, bodyText);
}

/** Network-level failure (no HTTP status) retaining the upstream error message. */
export function networkError(style: VideoApiStyle, action: string, error?: unknown): VideoGenError {
  const upstream = extractErrorCause(error);
  const networkCause =
    classifyError(error).errorCategory === 'request_failed'
      ? Object.assign(new Error(upstream ?? ''), { code: 'UND_ERR_SOCKET' })
      : error;
  const failure = describeToolError(
    `${providerLabel(style)} ${action}`,
    networkCause,
    'Inspect the saved task before retrying; do not submit another generation.',
  );
  return new RetryableProviderError(
    failure.error,
    `${providerLabel(style)} ${action} ${failure.errorCategory}`,
    networkCause,
  );
}
