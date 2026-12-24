import { ValidationError } from '@amaster.ai/pi-shared';
import { BaseProvider, type ResolvedProvider, type SearchParams } from './base.js';
import { requestJson } from './http.js';
import { type NormalizedSearch, type SearchPage, snippetResults } from './search-results.js';

const CLIENT_NAME = 'pi-web-access';
const MAX_QUERY_LENGTH = 2000;
const MAX_DOMAIN_FILTER_LENGTH = 1000;
const RECENCY_MINUTES: Record<NonNullable<SearchParams['timeRange']>, number> = {
  day: 1440,
  week: 10_080,
  month: 43_200,
  year: 525_600,
};

/**
 * TinySearch, TinyFish's web search API. Search only; one results page per call.
 * Opt-in: a set TINYFISH_API_KEY never makes it the automatic choice.
 */
export class TinyFishProvider extends BaseProvider {
  readonly id = 'tinyfish' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    if (params.query.length > MAX_QUERY_LENGTH) {
      throw new ValidationError(
        `TinySearch queries are limited to ${MAX_QUERY_LENGTH} characters.`,
      );
    }
    const { includeDomains: include, excludeDomains: exclude } = params;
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

    const data = await requestJson(provider, signal, {
      name: 'TinySearch',
      url,
      headers: (key) => ({
        'X-TF-Client-Name': CLIENT_NAME,
        ...provider.headers,
        'X-API-Key': key,
      }),
    });
    return {
      results: snippetResults(data.results === null ? [] : data.results),
    };
  }
}
