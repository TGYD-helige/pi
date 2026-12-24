import {
  readErrorBodyText,
  readResponseBytes,
  SafeToolError,
  truncateUtf8Bytes,
  UpstreamError,
  ValidationError,
} from '@amaster.ai/pi-shared';
import { providerDefaults } from '../config.js';
import { type ResolvedProvider, timeoutSignal } from './base.js';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function records<T extends object>(rows: T[] | undefined): T[] {
  if (!Array.isArray(rows) || !rows.every(isRecord)) {
    throw new ValidationError(
      'Provider returned an invalid response collection.',
      'invalid_response',
    );
  }
  return rows;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorDetail(detail: unknown) {
  const envelope = isRecord(detail) ? detail : undefined;
  const first = Array.isArray(envelope?.errors) ? envelope.errors[0] : undefined;
  const error = first ?? envelope?.error ?? detail;
  const nested = isRecord(error) ? error : undefined;
  const code = nested?.code ?? envelope?.code;
  const message = [nested?.message, envelope?.message, error].find(
    (value): value is string => typeof value === 'string' && Boolean(value.trim()),
  );
  return {
    message,
    ...(typeof code === 'string' || typeof code === 'number'
      ? { code: truncateUtf8Bytes(String(code), 128) }
      : {}),
  };
}

export function providerError(source: string, message: string, detail: unknown) {
  const upstream = errorDetail(detail);
  return new UpstreamError(message, {
    ...upstream,
    source,
    message: truncateUtf8Bytes(upstream.message ?? message, 4096),
  });
}

/** The caller owns the deadline, including any preceding protocol exchanges. */
export async function readProviderText(response: Response, name: string, signal: AbortSignal) {
  if (!response.ok) {
    const text = await readErrorBodyText(response, 4096);
    signal.throwIfAborted();
    // A truncated JSON document still carries useful upstream diagnostics.
    const upstream = errorDetail(text && parseJson(text));
    const cause = upstream.message ?? text;
    const message = `${name} API error ${response.status}${cause ? `: ${cause}` : '.'}`;
    throw new UpstreamError(
      message,
      { ...upstream, source: name, message: cause ?? message },
      response.status,
    );
  }
  const bytes = await readResponseBytes(response, MAX_RESPONSE_BYTES).catch((error: unknown) => {
    signal.throwIfAborted();
    const failure = new SafeToolError(`Read ${name} response`, error);
    if (failure.errorCategory === 'network_error') throw failure;
    throw error;
  });
  signal.throwIfAborted();
  return new TextDecoder().decode(bytes);
}

// The fetch dispatcher starts this budget before DNS. Multi-step protocols share it.
export function providerTimeoutMs(provider: ResolvedProvider): number {
  return provider.timeoutMs ?? providerDefaults[provider.id].timeoutMs ?? 30_000;
}

export async function requestProvider(
  name: string,
  url: string | URL,
  init: RequestInit & { signal: AbortSignal },
): Promise<Response> {
  init.signal.throwIfAborted();
  try {
    return await fetch(url, { ...init, redirect: 'error' });
  } catch (error) {
    init.signal.throwIfAborted();
    throw new SafeToolError(`${name} request`, error);
  }
}

// DeepSeek and Kimi accept the API root with or without the version suffix.
export function v1ToolUrl(baseUrl: string, tool: 'search' | 'search_pro' | 'fetch'): string {
  return `${baseUrl.replace(/\/$/, '').replace(/\/v1$/, '')}/v1/tools/${tool}`;
}

interface JsonRequest {
  name: string;
  url: URL | string;
  body?: unknown;
  headers?: (apiKey: string) => Record<string, string>;
  deadline?: number;
  array?: boolean;
}

export async function requestJson<T = Record<string, unknown>>(
  provider: ResolvedProvider,
  signal: AbortSignal | undefined,
  options: JsonRequest,
): Promise<T> {
  const { name, url, body, headers, deadline } = options;
  const defaults = providerDefaults[provider.id];
  const key = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : '';
  if (!key && !defaults.keyless) {
    throw new ValidationError(
      `${name} API key not configured. Set ${defaults.keyEnv} or configure in settings.json.`,
      'configuration_error',
    );
  }
  // Node can include invalid header values in exceptions.
  if (provider.apiKey && !/^[!-~]+$/.test(key)) {
    throw new ValidationError(
      `${name} API key contains characters that are not printable ASCII.`,
      'configuration_error',
    );
  }
  const timeout = providerTimeoutMs(provider);
  const remaining = deadline === undefined ? timeout : Math.min(timeout, deadline - Date.now());
  if (remaining <= 0)
    throw new DOMException(`${name} exceeded the elapsed-time budget`, 'TimeoutError');
  const requestSignal = timeoutSignal(remaining, signal);
  const response = await requestProvider(name, url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(headers ? headers(key) : { Authorization: `Bearer ${key}`, ...provider.headers }),
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    signal: requestSignal,
  });
  const text = await readProviderText(response, name, requestSignal);
  const data = parseJson(text);
  if (options.array ? !Array.isArray(data) : !isRecord(data)) {
    throw new ValidationError(`${name} returned an invalid response.`, 'invalid_response');
  }
  return data as T;
}
