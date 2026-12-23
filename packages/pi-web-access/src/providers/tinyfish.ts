import { ValidationError } from '@amaster.ai/pi-shared';
import type { ResolvedProvider, SearchParams } from './base.js';
import { JsonSearchProvider, type NormalizedSearch } from './json-search.js';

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
export class TinyFishProvider extends JsonSearchProvider {
  readonly id = 'tinyfish' as const;

  protected readonly service = 'TinySearch';
  protected readonly requiredKeyEnv = 'TINYFISH_API_KEY';

  protected request(params: NormalizedSearch, provider: ResolvedProvider, apiKey: string) {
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

    return {
      url,
      headers: {
        'X-TF-Client-Name': CLIENT_NAME,
        ...provider.headers,
        'X-API-Key': apiKey,
      },
    };
  }

  protected override rows(data: Record<string, unknown>) {
    return data.results === null ? [] : data.results;
  }
}
