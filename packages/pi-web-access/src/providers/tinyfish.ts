import { domainToASCII } from 'node:url';
import { readErrorBodyText, readResponseBytes, ValidationError } from '@amaster.ai/pi-shared';
import type { ResolvedProvider, SearchParams, SearchResponse, SearchResult } from './base.js';
import { BaseProvider, timeoutSignal } from './base.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const CLIENT_NAME = 'pi-web-access';
const MAX_QUERY_LENGTH = 2000;
const MAX_DOMAIN_FILTER_LENGTH = 1000;
const RECENCY_MINUTES: Record<NonNullable<SearchParams['timeRange']>, number> = {
  day: 1440,
  week: 10_080,
  month: 43_200,
  year: 525_600,
};

interface TinySearchResult {
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
}

function normalizeDomains(values: string[] | undefined): string[] {
  return (values ?? []).map((value) => {
    const domain = domainToASCII(value.trim()).replace(/\.$/, '');
    if (!domain || /[/?#\\]/.test(value) || !/^[a-z0-9.-]+$/.test(domain)) {
      throw new ValidationError('Expected a hostname in includeDomains or excludeDomains.');
    }
    return domain;
  });
}

/**
 * TinySearch, TinyFish's web search API. Search only; one results page per call.
 * Opt-in: a set TINYFISH_API_KEY never makes it the automatic choice.
 */
export class TinyFishProvider extends BaseProvider {
  readonly id = 'tinyfish' as const;

  override async search(
    params: SearchParams,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchResponse> {
    const apiKey = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : '';
    if (!apiKey) {
      throw new ValidationError(
        'TinyFish API key not configured. Set TINYFISH_API_KEY env var or configure in settings.json.',
        'configuration_error',
      );
    }
    // Node's fetch echoes an invalid header value in its error message.
    if (!/^[!-~]+$/.test(apiKey)) {
      throw new ValidationError(
        'TinyFish API key contains characters that are not printable ASCII.',
        'configuration_error',
      );
    }
    if (params.query.length > MAX_QUERY_LENGTH) {
      throw new ValidationError(
        `TinySearch queries are limited to ${MAX_QUERY_LENGTH} characters.`,
      );
    }
    const include = normalizeDomains(params.includeDomains);
    const exclude = normalizeDomains(params.excludeDomains);
    if (include.join(',').length + exclude.join(',').length > MAX_DOMAIN_FILTER_LENGTH) {
      throw new ValidationError(
        `TinySearch domain filters are limited to ${MAX_DOMAIN_FILTER_LENGTH} characters in total.`,
      );
    }

    const url = new URL(provider.baseUrl);
    url.searchParams.set('query', params.query);
    if (params.topic === 'news') url.searchParams.set('domain_type', 'news');
    if (params.timeRange) {
      url.searchParams.set('recency_minutes', String(RECENCY_MINUTES[params.timeRange]));
    }
    if (include.length) url.searchParams.set('include_domains', include.join(','));
    if (exclude.length) url.searchParams.set('exclude_domains', exclude.join(','));

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-TF-Client-Name': CLIENT_NAME,
        ...provider.headers,
        'X-API-Key': apiKey,
      },
      redirect: 'error',
      signal: timeoutSignal(provider.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal),
    });

    if (!response.ok) {
      const text = await readErrorBodyText(response, 4096);
      throw Object.assign(
        new Error(
          text
            ? `TinySearch API error ${response.status}: ${text}`
            : `TinySearch API error ${response.status}.`,
        ),
        { status: response.status },
      );
    }

    const bytes = await readResponseBytes(response, MAX_RESPONSE_BYTES);
    let data: unknown;
    try {
      data = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new ValidationError(
        'TinySearch returned a response that is not JSON.',
        'invalid_response',
      );
    }
    const rawResults =
      data && typeof data === 'object' ? (data as { results?: unknown }).results : undefined;
    if (!data || typeof data !== 'object' || (rawResults != null && !Array.isArray(rawResults))) {
      throw new ValidationError(
        'TinySearch returned results in an unexpected shape.',
        'invalid_response',
      );
    }

    const maxResults = params.maxResults ?? 5;
    const limit = Number.isFinite(maxResults) ? Math.max(Math.trunc(maxResults), 1) : 5;
    const results: SearchResult[] = ((rawResults ?? []) as TinySearchResult[])
      .filter(
        (item): item is TinySearchResult & { url: string } =>
          typeof item?.url === 'string' && /^https?:\/\//i.test(item.url),
      )
      .slice(0, limit)
      .map((item) => ({
        title: (typeof item.title === 'string' && item.title) || item.url,
        url: item.url,
        content: typeof item.snippet === 'string' ? item.snippet : '',
      }));

    return { provider: provider.id, query: params.query, results };
  }
}
