import { domainToASCII } from 'node:url';
import { readErrorBodyText, readResponseBytes, ValidationError } from '@amaster.ai/pi-shared';
import {
  BaseProvider,
  type ResolvedProvider,
  type SearchParams,
  type SearchResponse,
  type SearchResult,
  timeoutSignal,
} from './base.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeHost(value: string): string {
  return domainToASCII(value.trim()).replace(/^\.|\.$/g, '');
}

function normalizeDomains(values: string[] = []): string[] {
  return values.map((value) => {
    const domain = normalizeHost(value);
    if (!domain || /[/?#\\]/.test(value) || !/^[a-z0-9.-]+$/.test(domain)) {
      throw new ValidationError('Expected a hostname in includeDomains or excludeDomains.');
    }
    return domain;
  });
}

function normalizeSearch(params: SearchParams, limit: number) {
  const max = params.maxResults ?? 5;
  return {
    ...params,
    includeDomains: normalizeDomains(params.includeDomains),
    excludeDomains: normalizeDomains(params.excludeDomains),
    maxResults: Math.min(limit, Number.isFinite(max) ? Math.max(1, Math.trunc(max)) : 5),
  };
}

function belongsTo(host: string, domains: string[]): boolean {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function readSearchResponse(response: Response, name: string, signal: AbortSignal) {
  if (response.ok) {
    const bytes = await readResponseBytes(response, MAX_RESPONSE_BYTES);
    signal.throwIfAborted();
    const data = parseJson(new TextDecoder().decode(bytes));
    if (!isRecord(data)) {
      throw new ValidationError(`${name} returned an invalid JSON object.`, 'invalid_response');
    }
    return data;
  }
  const text = await readErrorBodyText(response, 4096);
  signal.throwIfAborted();
  const data = text && parseJson(text);
  // A truncated JSON document still carries useful upstream diagnostics.
  const cause = isRecord(data) && typeof data.error === 'string' && data.error ? data.error : text;
  const message = `${name} API error ${response.status}${cause ? `: ${cause}` : '.'}`;
  throw Object.assign(new Error(message), { status: response.status });
}

export type NormalizedSearch = ReturnType<typeof normalizeSearch>;

interface SearchRequest {
  url: URL | string;
  headers: Record<string, string>;
  body?: string;
}

/** Single-request JSON providers share the transport and enforce filters after decoding. */
export abstract class JsonSearchProvider extends BaseProvider {
  protected abstract readonly service: string;
  protected abstract readonly requiredKeyEnv: string | undefined;
  protected readonly limit: number = Infinity;
  protected readonly linkField: string = 'url';

  protected abstract request(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    apiKey: string,
  ): SearchRequest;

  protected rows(data: Record<string, unknown>): unknown {
    return data.results;
  }

  protected source(row: Record<string, unknown>) {
    const link = row[this.linkField];
    if (typeof link !== 'string' || !/^https?:\/\//i.test(link)) return;
    const url = URL.parse(link);
    if (!url) return;
    return {
      url,
      host: normalizeHost(url.hostname),
      result: {
        title: (typeof row.title === 'string' && row.title) || link,
        url: link,
        content: typeof row.snippet === 'string' ? row.snippet : '',
      },
    };
  }

  override async search(
    params: SearchParams,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchResponse> {
    const apiKey = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : '';
    if (!apiKey && this.requiredKeyEnv) {
      throw new ValidationError(
        `${this.service} API key not configured. Set ${this.requiredKeyEnv} or configure in settings.json.`,
        'configuration_error',
      );
    }
    // Reject invalid header values before fetch can echo them in an exception.
    if (provider.apiKey && !/^[!-~]+$/.test(apiKey)) {
      throw new ValidationError(
        `${this.service} API key contains characters that are not printable ASCII.`,
        'configuration_error',
      );
    }

    const normalized = normalizeSearch(params, this.limit);
    const { url, headers, body } = this.request(normalized, provider, apiKey);
    const requestSignal = timeoutSignal(provider.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal);
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Accept: 'application/json', ...headers },
      ...(body === undefined ? {} : { body }),
      redirect: 'error',
      signal: requestSignal,
    });
    const data = await readSearchResponse(response, this.service, requestSignal);
    const results = this.results(this.rows(data), normalized);
    return { provider: provider.id, query: params.query, results };
  }

  private results(
    rows: unknown,
    { includeDomains, excludeDomains, maxResults }: NormalizedSearch,
  ): SearchResult[] {
    if (!Array.isArray(rows)) {
      throw new ValidationError(
        `${this.service} returned results in an unexpected shape.`,
        'invalid_response',
      );
    }
    const results: SearchResult[] = [];
    let usable = false;
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const source = this.source(row);
      if (!source) continue;
      usable = true;
      const { host, result } = source;
      if (!host && (includeDomains.length || excludeDomains.length)) continue;
      if (includeDomains.length && !belongsTo(host, includeDomains)) continue;
      if (belongsTo(host, excludeDomains)) continue;
      results.push(result);
      if (results.length === maxResults) break;
    }
    if (rows.length && !usable) {
      throw new ValidationError(
        `${this.service} returned results without a usable link.`,
        'invalid_response',
      );
    }
    return results;
  }
}
