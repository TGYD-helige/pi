import { domainToASCII } from 'node:url';
import { readErrorBodyText, readResponseBytes, ValidationError } from '@amaster.ai/pi-shared';
import type { ResolvedProvider, SearchParams, SearchResponse, SearchResult } from './base.js';
import { BaseProvider, timeoutSignal } from './base.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_LENGTH = 500;
/** SearchApi reports a search without matches as HTTP 200 with this `error`. */
const NO_RESULTS_ERROR = "Google didn't return any results.";
const TIME_PERIOD: Record<NonNullable<SearchParams['timeRange']>, string> = {
  day: 'last_day',
  week: 'last_week',
  month: 'last_month',
  year: 'last_year',
};

interface GoogleResult extends SearchResult {
  /** Host the result belongs to; empty when only an opaque redirect is known. */
  site: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeHost(value: string): string {
  return domainToASCII(value.trim()).replace(/^\.|\.$/g, '');
}

function normalizeDomains(values: string[] | undefined): string[] {
  return (values ?? []).map((value) => {
    const domain = normalizeHost(value);
    if (!domain || /[/?#\\]/.test(value) || !/^[a-z0-9.-]+$/.test(domain)) {
      throw new ValidationError('Expected a hostname in includeDomains or excludeDomains.');
    }
    return domain;
  });
}

function belongsTo(site: string, domains: string[]): boolean {
  return domains.some((domain) => site === domain || site.endsWith(`.${domain}`));
}

/** Read SearchApi's own `error` text, bounded and without the key; never the raw body. */
function errorText(body: unknown, apiKey: string): string {
  if (!isRecord(body) || typeof body.error !== 'string') return '';
  return body.error
    .replaceAll(apiKey, '[redacted]')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .slice(0, MAX_ERROR_LENGTH);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Convert one `organic_results` row, or return nothing when it has no usable link. */
function toResult(row: unknown): GoogleResult[] {
  if (!isRecord(row) || typeof row.link !== 'string') return [];
  const url = URL.parse(row.link);
  if (!url || !/^https?:$/.test(url.protocol)) return [];
  // Google hides some targets behind google.com/goto, so only `domain` names the real site.
  const redirect = /(^|\.)google\.com$/.test(url.hostname) && url.pathname === '/goto';
  const domain = typeof row.domain === 'string' ? normalizeHost(row.domain) : '';
  const title = (typeof row.title === 'string' && row.title) || domain || row.link;
  return [
    {
      title: redirect && domain && title !== domain ? `${title} (${domain})` : title,
      url: row.link,
      content: typeof row.snippet === 'string' ? row.snippet : '',
      site: domain || (redirect ? '' : normalizeHost(url.hostname)),
    },
  ];
}

/**
 * Google web search through SearchApi. Search only; one results page per call.
 * Opt-in: a set SEARCHAPI_API_KEY never makes it the automatic choice.
 */
export class SearchApiProvider extends BaseProvider {
  readonly id = 'searchapi' as const;

  override async search(
    params: SearchParams,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchResponse> {
    const apiKey = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : '';
    if (!apiKey) {
      throw new ValidationError(
        'SearchApi API key not configured. Set SEARCHAPI_API_KEY env var or configure in settings.json.',
        'configuration_error',
      );
    }
    // Node's fetch echoes an invalid header value in its error message.
    if (!/^[!-~]+$/.test(apiKey)) {
      throw new ValidationError(
        'SearchApi API key contains characters that are not printable ASCII.',
        'configuration_error',
      );
    }
    const include = normalizeDomains(params.includeDomains);
    const exclude = normalizeDomains(params.excludeDomains);

    const terms = [params.query];
    if (include.length) terms.push(`(${include.map((domain) => `site:${domain}`).join(' OR ')})`);
    terms.push(...exclude.map((domain) => `-site:${domain}`));

    const url = new URL(`${provider.baseUrl.replace(/\/$/, '')}/search`);
    url.searchParams.set('engine', 'google');
    url.searchParams.set('q', terms.join(' '));
    if (params.timeRange) url.searchParams.set('time_period', TIME_PERIOD[params.timeRange]);

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...provider.headers,
        Authorization: `Bearer ${apiKey}`,
      },
      redirect: 'error',
      signal: timeoutSignal(provider.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal),
    });

    if (!response.ok) {
      const text = errorText(parseJson((await readErrorBodyText(response, 4096)) ?? ''), apiKey);
      throw Object.assign(
        new Error(
          text
            ? `SearchApi API error ${response.status}: ${text}`
            : `SearchApi API error ${response.status}.`,
        ),
        { status: response.status },
      );
    }

    const bytes = await readResponseBytes(response, MAX_RESPONSE_BYTES);
    const data = parseJson(new TextDecoder().decode(bytes));
    if (!isRecord(data)) {
      throw new ValidationError(
        'SearchApi returned a response that is not a JSON object.',
        'invalid_response',
      );
    }
    const noResults = data.error === NO_RESULTS_ERROR;
    if (data.error && !noResults) {
      throw new Error(`SearchApi search failed: ${errorText(data, apiKey) || 'unknown error'}`);
    }

    const rows = data.organic_results ?? [];
    if (!Array.isArray(rows) || (!rows.length && !noResults && !isRecord(data.search_metadata))) {
      throw new ValidationError(
        'SearchApi returned results in an unexpected shape.',
        'invalid_response',
      );
    }
    const found = rows.flatMap(toResult);
    if (rows.length && !found.length) {
      throw new ValidationError(
        'SearchApi returned results without a usable link.',
        'invalid_response',
      );
    }

    // Google can widen a site: query, and a redirect without a known site cannot be checked.
    const filtered =
      include.length || exclude.length
        ? found.filter(
            ({ site }) =>
              site && (!include.length || belongsTo(site, include)) && !belongsTo(site, exclude),
          )
        : found;
    const maxResults = params.maxResults ?? 5;
    const limit = Number.isFinite(maxResults) ? Math.max(Math.trunc(maxResults), 1) : 5;
    return {
      provider: provider.id,
      query: params.query,
      results: filtered.slice(0, limit).map(({ title, url, content }) => ({ title, url, content })),
    };
  }
}
