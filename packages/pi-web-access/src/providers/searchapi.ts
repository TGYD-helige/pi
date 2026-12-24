import { truncateUtf8Bytes, ValidationError } from '@amaster.ai/pi-shared';
import { BaseProvider, type ResolvedProvider, type SearchParams } from './base.js';
import { isRecord, providerError, requestJson } from './http.js';
import { type NormalizedSearch, normalizeHost, type SearchPage } from './search-results.js';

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
export class SearchApiProvider extends BaseProvider {
  readonly id = 'searchapi' as const;

  protected override readonly resultCap = 10;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const { includeDomains: include, excludeDomains: exclude } = params;

    const terms = [params.query];
    if (include.length) terms.push(`(${include.map((domain) => `site:${domain}`).join(' OR ')})`);
    terms.push(...exclude.map((domain) => `-site:${domain}`));

    const url = new URL(`${provider.baseUrl.replace(/\/$/, '')}/search`);
    url.searchParams.set('engine', 'google');
    url.searchParams.set('q', terms.join(' '));
    if (params.timeRange) url.searchParams.set('time_period', TIME_PERIOD[params.timeRange]);

    const data = await requestJson(provider, signal, {
      name: 'SearchApi',
      url,
      headers: (key) => ({ ...provider.headers, Authorization: `Bearer ${key}` }),
    });
    const noResults = data.error === NO_RESULTS_ERROR;
    if (data.error && !noResults) {
      const message = typeof data.error === 'string' ? data.error : JSON.stringify(data.error);
      throw providerError(
        'SearchApi',
        `SearchApi search failed: ${truncateUtf8Bytes(message, MAX_ERROR_BYTES)}`,
        data,
      );
    }

    const rows = data.organic_results === undefined ? [] : data.organic_results;
    const status = isRecord(data.search_metadata) ? data.search_metadata.status : undefined;
    if (
      !Array.isArray(rows) ||
      (rows.length
        ? noResults || (status !== undefined && status !== 'Success')
        : !noResults && status !== 'Success')
    ) {
      throw new ValidationError(
        'SearchApi returned results in an unexpected shape.',
        'invalid_response',
      );
    }
    const results = rows.map((row) => {
      const url = typeof row?.link === 'string' ? row.link : '';
      const target = URL.parse(url);
      const domain = typeof row?.domain === 'string' ? normalizeHost(row.domain) : '';
      const title = (typeof row?.title === 'string' && row.title) || domain || url;
      const content = typeof row?.snippet === 'string' ? row.snippet : '';
      if (
        target?.pathname === '/goto' &&
        /(^|\.)google\.com$/.test(normalizeHost(target.hostname))
      ) {
        return {
          url,
          content,
          redirectHost: domain,
          title: domain && title !== domain ? `${title} (${domain})` : title,
        };
      }
      return { url, title, content };
    });
    return { results };
  }
}
