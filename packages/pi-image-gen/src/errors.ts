import {
  classifyError,
  describeToolError,
  extractErrorCause,
  hostFromUrl,
  readErrorBodyExcerpt,
  readErrorBodyText,
  readResponseBytes,
  SafeToolError,
  ValidationError,
} from '@amaster.ai/pi-shared';
import type { ResolvedProvider } from './types.js';

/**
 * Structured error wrapper for pi-image-gen. Carries an actionable summary
 * (`message`), a terse `logSummary` for stderr, and retains the bounded
 * upstream cause (`upstreamMessage`) when an underlying provider, network,
 * download, or filesystem error triggered the failure.
 */
export class ImageGenError extends SafeToolError {
  readonly logSummary: string;
  constructor(message: string, logSummary: string, cause?: unknown) {
    super('Media operation', cause);
    this.message = message;
    this.name = 'ImageGenError';
    this.logSummary = logSummary.split(/[\r\n]/, 1)[0] || 'image generation failed';
  }
}

export function toLogSummary(error: unknown): string {
  if (error instanceof ImageGenError) return error.logSummary;
  return error instanceof Error ? 'unexpected error' : 'unexpected non-error throw';
}

export function errorMessageForUser(error: unknown): string {
  if (error instanceof ImageGenError) return error.message;
  const failure = describeToolError(
    'Image generation',
    error,
    'Check whether the provider completed the request before retrying.',
  );
  return failure.cause ? `${failure.error} Cause: ${failure.cause}` : failure.error;
}

export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '<url>';
  }
}

export function providerLogLabel(provider: ResolvedProvider): string {
  return provider.builtIn ? provider.name : 'Custom provider';
}

/** Missing-API-key error naming the exact env var / settings path to fix. */
export function missingKeyError(provider: ResolvedProvider): ImageGenError {
  return new ImageGenError(
    `Provider "${provider.id}" has no API key. Tell the user to set ${providerLocator(provider)}.`,
    `${providerLogLabel(provider)} missing API key`,
  );
}

/** Short category label for an HTTP status. */
function httpCategory(status: number): string {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'not-found';
  if (status === 429) return 'rate-limit';
  if (status >= 500 && status < 600) return 'server-error';
  if (status === 400 || status === 422) return 'bad-request';
  return 'http-error';
}

function isContentPolicyCode(code: unknown): boolean {
  return (
    typeof code === 'string' &&
    /^(?:content_policy_violation|DataInspectionFailed|data_inspection_failed|(?:InputText|InputImage|OutputImage)(?:SensitiveContentDetected(?:\.(?:PolicyViolation|PrivacyInformation|DeepFake))?|RiskDetection))$/.test(
      code,
    )
  );
}

function parseTruncatedJson(text: string): unknown {
  let closing = '';
  let suffixes = ['', ':null', 'null', '"":null', '0'];
  // Complete only the end of the input so native parsing still validates the prefix.
  for (const match of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}[\]"]/g)) {
    const token = match[0];
    if (token === '"') {
      const fragment = text.slice(match.index);
      if (
        [...fragment].some((char) => char.charCodeAt(0) < 32) ||
        !/^"(?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*(?:\\(?:u[0-9a-fA-F]{0,3})?)?$/.test(
          fragment,
        )
      ) {
        return undefined;
      }
      // An unfinished string must never become an exact policy code.
      text = `${text.slice(0, match.index)}"…"`;
      suffixes = ['', ':null'];
      break;
    }
    if (token === '{' || token === '[') {
      closing = (token === '{' ? '}' : ']') + closing;
    } else if (token === '}' || token === ']') {
      if (token !== closing[0]) return undefined;
      closing = closing.slice(1);
    }
  }
  const token = /[a-z]+$/.exec(text)?.[0];
  const literal = token && ['true', 'false', 'null'].find((value) => value.startsWith(token));
  if (literal) suffixes.push(literal.slice(token.length));
  for (const suffix of suffixes) {
    try {
      return JSON.parse(text + suffix + closing);
    } catch {
      // The same cut can occur at an object key or a value.
    }
  }
  return undefined;
}

function isContentPolicyRejection(bodyText: string, truncated: boolean): boolean {
  try {
    const body: unknown = truncated ? parseTruncatedJson(bodyText) : JSON.parse(bodyText);
    if (!body || typeof body !== 'object') return false;
    const error = 'error' in body ? body.error : undefined;
    const code =
      error && typeof error === 'object' && 'code' in error
        ? error.code
        : 'code' in body
          ? body.code
          : undefined;
    return isContentPolicyCode(code);
  } catch {
    return false;
  }
}

/**
 * Actionable error for a provider HTTP failure, retaining the bounded upstream
 * response body when available.
 */
export function classifyHttpError(
  res: Response,
  provider: ResolvedProvider,
  bodyText?: string,
  truncated = false,
): ImageGenError {
  const where = providerLocator(provider);
  const summary = `${providerLogLabel(provider)} HTTP ${res.status} (${httpCategory(res.status)})`;
  const err = (message: string) =>
    new ImageGenError(
      message,
      summary,
      Object.assign(new Error(bodyText ?? ''), { status: res.status }),
    );

  if (res.status === 401 || res.status === 403) {
    return err(
      `${provider.name} rejected the API key (HTTP ${res.status}). Tell the user to verify ${where}. Do not retry — this will keep failing until the key is fixed.`,
    );
  }
  if (res.status === 404) {
    return err(
      `${provider.name} returned 404 at this baseUrl. Tell the user to verify ${providerBaseUrlLocator(provider)} — the model id may be wrong, or this gateway doesn't expose the image API.`,
    );
  }
  if (res.status === 429) {
    return err(
      `${provider.name} rate-limited the request (HTTP 429). Wait a few seconds before retrying, or suggest a different provider/model.`,
    );
  }
  if (res.status >= 500 && res.status < 600) {
    return err(
      `${provider.name} had a server-side failure (HTTP ${res.status}). This is likely transient — one retry is reasonable, but if it keeps failing tell the user the provider is down.`,
    );
  }
  if (res.status === 400 || res.status === 422) {
    if (bodyText && isContentPolicyRejection(bodyText, truncated)) {
      return err(
        `${provider.name} rejected the request under its content policy (HTTP ${res.status}).`,
      );
    }
    return err(
      `${provider.name} rejected the request (HTTP ${res.status}). Check the provider error before retrying.`,
    );
  }
  return err(`${provider.name} returned HTTP ${res.status}.`);
}

/** Read a bounded HTTP error body, then throw its classified error with upstream cause. */
export async function throwHttpError(res: Response, provider: ResolvedProvider): Promise<never> {
  const { text, truncated } = await readErrorBodyExcerpt(res);
  throw classifyHttpError(res, provider, text, truncated);
}

/** Structured cancellation check; the writable name is compared, never logged. */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** Short category label for a non-HTTP (network/parse) error. */
function networkCategory(error: unknown): string {
  const category = classifyError(error).errorCategory;
  if (category === 'timeout') return 'timeout';
  if (category === 'cancelled') return 'cancelled';
  if (category === 'network_error') return 'unreachable';
  const msg =
    error instanceof Error
      ? error.message.slice(0, 1024)
      : typeof error === 'string'
        ? error.slice(0, 1024)
        : '';
  if (/timeout|timed out|ETIMEDOUT/i.test(msg)) return 'timeout';
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET/i.test(msg)) return 'unreachable';
  return 'network-error';
}

export function describeNetworkError(error: unknown, provider: ResolvedProvider): ImageGenError {
  const category = networkCategory(error);
  const summary = `${providerLogLabel(provider)} request failed (${category})`;
  const upstream = extractErrorCause(error);
  const err = (message: string) =>
    new ImageGenError(
      message,
      summary,
      Object.assign(new Error(upstream ?? ''), {
        errorCategory:
          category === 'unreachable' || category === 'network-error' ? 'network_error' : category,
      }),
    );
  if (category === 'cancelled') {
    return err(`Request to ${provider.name} was cancelled.`);
  }
  if (category === 'timeout') {
    return err(
      `Request to ${provider.name} timed out. The provider was too slow — try a smaller \`n\`, a different model, or check ${providerBaseUrlLocator(provider)}.`,
    );
  }
  if (category === 'unreachable') {
    return err(
      `Cannot reach ${provider.name}. Tell the user to check network connectivity or verify ${providerBaseUrlLocator(provider)}.`,
    );
  }
  return err(`${provider.name} request failed because of a network error.`);
}

// 100 MiB of base64 image data expands to ~133.3 MiB plus JSON framing.
export const MAX_RESPONSE_BODY_BYTES = 160 * 1024 * 1024;

export async function readBodyText(res: Response, provider: ResolvedProvider): Promise<string> {
  try {
    if (!res.body) return await res.text();
    return new TextDecoder().decode(await readResponseBytes(res, MAX_RESPONSE_BODY_BYTES));
  } catch (error) {
    if (error instanceof Error && /size ceiling/i.test(error.message)) {
      throw new ImageGenError(
        `${provider.name} returned a response that exceeds the size ceiling.`,
        `${providerLogLabel(provider)} response too large`,
        error,
      );
    }
    throw describeNetworkError(error, provider);
  }
}

function downloadNetworkCode(error: unknown): string | undefined {
  const codes =
    /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EPIPE|UND_ERR_SOCKET|ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/;
  const rejected = error;
  for (let depth = 0; depth < 4 && error instanceof Error; depth++, error = error.cause) {
    if ('code' in error && typeof error.code === 'string' && codes.test(error.code)) {
      return error.code;
    }
  }

  const message = extractErrorCause(rejected, 1024);
  const token = message?.match(/(?:^|\breason:\s*)([A-Z][A-Z0-9_]+)(?=$|[\s,;])/)?.[1];
  return token && codes.test(token) ? token : undefined;
}

function downloadHasExpired(status: number, body: string): boolean {
  if (status !== 400 && status !== 401 && status !== 403) return false;
  const expiry = /^(?:Signed URL (?:has )?expired|Request has expired)(?:[.!:]|$)/i;
  if (expiry.test(body)) return true;
  if (/^(?:<\?xml[^>]*\?>\s*)?<Error[\s>]/i.test(body)) {
    const code = /<Code>\s*([^<]+?)\s*<\/Code>/i.exec(body)?.[1];
    const message = /<Message>\s*([^<]+?)\s*<\/Message>/i.exec(body)?.[1];
    return code === 'ExpiredToken' || (message !== undefined && expiry.test(message));
  }
  try {
    const payload: unknown = JSON.parse(body);
    if (!payload || typeof payload !== 'object') return false;
    const detail =
      'error' in payload && payload.error && typeof payload.error === 'object'
        ? payload.error
        : payload;
    return (
      ('code' in detail && detail.code === 'ExpiredToken') ||
      ('message' in detail &&
        typeof detail.message === 'string' &&
        expiry.test(detail.message.trim()))
    );
  } catch {
    return false;
  }
}

export function describeDownloadError(
  what: string,
  url: string,
  cause: { httpStatus: number; bodyText?: string | undefined } | { rejected: unknown },
): ImageGenError {
  const host = hostFromUrl(url)?.slice(0, 253) ?? 'the remote host';
  if ('httpStatus' in cause) {
    const expired = downloadHasExpired(cause.httpStatus, cause.bodyText ?? '');
    return new ImageGenError(
      `Failed to download ${what} from ${host} (HTTP ${cause.httpStatus}). Tell the user to verify the URL is reachable.`,
      `${what} download failed (HTTP ${cause.httpStatus})`,
      Object.assign(
        new Error(expired ? 'Signed URL expired or its credentials have expired.' : ''),
        {
          status: cause.httpStatus,
        },
      ),
    );
  }

  const error = cause.rejected;
  if (error instanceof Error) {
    const publicDestination = 'Outbound URL must use a public HTTP(S) destination.';
    if (
      error.message === publicDestination ||
      (error instanceof ValidationError && error.message.startsWith(publicDestination))
    ) {
      return new ImageGenError(publicDestination, `${what} rejected (unsafe URL)`);
    }
    if (error.message === 'Outbound request exceeded the redirect limit.') {
      return new ImageGenError(error.message, `${what} rejected (unsafe URL)`);
    }
    if (error.message === 'Remote response exceeds the size ceiling.') {
      return new ImageGenError(error.message, `${what} rejected (too large)`);
    }
  }

  const category = networkCategory(error);
  // Download hosts and transport exceptions may echo credentials in any encoding.
  // Disclose only known diagnostics, never their original text.
  const diagnostic =
    downloadNetworkCode(error) ?? (category === 'timeout' ? 'download timed out' : undefined);
  return new ImageGenError(
    category === 'timeout'
      ? `Downloading ${what} from ${host} timed out. Retry the download when connectivity recovers.`
      : category === 'cancelled'
        ? `Downloading ${what} from ${host} was cancelled.`
        : `Could not reach ${host} to download ${what}. Tell the user to verify the URL is reachable.`,
    `${what} download failed (${category})`,
    Object.assign(new Error(diagnostic ?? ''), {
      errorCategory:
        category === 'unreachable' || category === 'network-error' ? 'network_error' : category,
    }),
  );
}

/** Read a bounded download error body, then throw its classified error with upstream cause. */
export async function throwDownloadHttpError(
  what: string,
  url: string,
  res: Response,
): Promise<never> {
  const bodyText = await readErrorBodyText(res, 4096);
  throw describeDownloadError(what, url, { httpStatus: res.status, bodyText });
}

export function describeWriteError(what: string, error: unknown): ImageGenError {
  const rawCode = (error as NodeJS.ErrnoException | undefined)?.code;
  const code = typeof rawCode === 'string' && /^E[A-Z]+$/.test(rawCode) ? rawCode : undefined;
  const reason =
    code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
      ? 'permission was denied'
      : code === 'ENOSPC'
        ? 'the disk is full'
        : code === 'ENOTDIR' || code === 'ENOENT'
          ? 'the path is invalid'
          : 'of a filesystem error';
  return new ImageGenError(
    `Could not ${what} because ${reason}. Tell the user to check the configured output directory (pi-image-gen.outputDir or the tool's outputDir) points at a writable path.`,
    `${what} failed (${code ?? 'fs-error'})`,
    error,
  );
}

export function cancelledError(what: string): ImageGenError {
  return new ImageGenError(
    `${what} was cancelled.`,
    `${what} cancelled`,
    new DOMException('Cancelled', 'AbortError'),
  );
}

/**
 * Settings path where the user should fix the apiKey: the env var for built-ins,
 * the JSON path for customProviders. Also used to name the key in HTTP-401 hints.
 */
function providerLocator(provider: ResolvedProvider): string {
  if (provider.builtIn) {
    const envVar = BUILT_IN_ENV_VAR[provider.id] ?? `${provider.id.toUpperCase()}_API_KEY`;
    return `the ${envVar} env var (or pi-image-gen.providers.${provider.id}.apiKey in settings.json)`;
  }
  return `pi-image-gen.customProviders.${provider.id}.apiKey in settings.json`;
}

function providerBaseUrlLocator(provider: ResolvedProvider): string {
  if (provider.builtIn) {
    return `pi-image-gen.providers.${provider.id}.baseUrl`;
  }
  return `pi-image-gen.customProviders.${provider.id}.baseUrl`;
}

const BUILT_IN_ENV_VAR: Record<string, string> = {
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  dashscope: 'DASHSCOPE_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  ark: 'ARK_API_KEY',
  loopling: 'LOOPLING_API_KEY',
};
