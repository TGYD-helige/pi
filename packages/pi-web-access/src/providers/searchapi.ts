import { truncateUtf8Bytes, ValidationError } from '@amaster.ai/pi-shared';
import type { ResolvedProvider, SearchParams } from './base.js';
import {
  isRecord,
  JsonSearchProvider,
  type NormalizedSearch,
  normalizeHost,
} from './json-search.js';

const MAX_ERROR_BYTES = 500;
/** SearchApi reports a search without matches as HTTP 200 with this `error`. */
const NO_RESULTS_ERROR = "Google didn't return any results.";
const TIME_PERIOD: Record<NonNullable<SearchParams['timeRange']>, string> = {
  day: 'last_day',
  week: 'last_week',
  month: 'last_month',
  year: 'last_year',
};

/**
 * Google web search through SearchApi. Search only; one results page per call.
 * Opt-in: a set SEARCHAPI_API_KEY never makes it the automatic choice.
 */
export class SearchApiProvider extends JsonSearchProvider {
  readonly id = 'searchapi' as const;

  protected readonly service = 'SearchApi';
  protected readonly requiredKeyEnv = 'SEARCHAPI_API_KEY';
  protected override readonly limit = 10;
  protected override readonly linkField = 'link';

  protected request(params: NormalizedSearch, provider: ResolvedProvider, apiKey: string) {
    const { includeDomains: include, excludeDomains: exclude } = params;

    const terms = [params.query];
    if (include.length) terms.push(`(${include.map((domain) => `site:${domain}`).join(' OR ')})`);
    terms.push(...exclude.map((domain) => `-site:${domain}`));

    const url = new URL(`${provider.baseUrl.replace(/\/$/, '')}/search`);
    url.searchParams.set('engine', 'google');
    url.searchParams.set('q', terms.join(' '));
    if (params.timeRange) url.searchParams.set('time_period', TIME_PERIOD[params.timeRange]);

    return {
      url,
      headers: {
        ...provider.headers,
        Authorization: `Bearer ${apiKey}`,
      },
    };
  }

  protected override rows(data: Record<string, unknown>) {
    const noResults = data.error === NO_RESULTS_ERROR;
    if (data.error && !noResults) {
      const message = typeof data.error === 'string' ? data.error : JSON.stringify(data.error);
      throw new Error(`SearchApi search failed: ${truncateUtf8Bytes(message, MAX_ERROR_BYTES)}`);
    }

    const rows = data.organic_results === undefined ? [] : data.organic_results;
    const success = isRecord(data.search_metadata) && data.search_metadata.status === 'Success';
    if (!Array.isArray(rows) || (!rows.length && !noResults && !success)) {
      throw new ValidationError(
        'SearchApi returned results in an unexpected shape.',
        'invalid_response',
      );
    }
    return rows;
  }

  protected override source(row: Record<string, unknown>) {
    const source = super.source(row);
    if (!source) return;
    const domain = typeof row.domain === 'string' ? normalizeHost(row.domain) : '';
    const { result } = source;
    if (!row.title && domain) result.title = domain;
    // Opaque redirects need a reported host. An unknown host fails active filters.
    if (/(^|\.)google\.com$/.test(source.host) && source.url.pathname === '/goto') {
      source.host = domain;
      if (domain && result.title !== domain) result.title += ` (${domain})`;
    }
    return source;
  }
}
