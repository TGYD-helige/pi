import type { ResolvedProvider, SearchParams } from './base.js';
import { JsonSearchProvider, type NormalizedSearch } from './json-search.js';

const APP_TITLE = 'pi-web-access';
/** Keenable accepts 1 to 50 results per search. */
const MAX_RESULTS_LIMIT = 50;
const PUBLISHED_AFTER: Record<NonNullable<SearchParams['timeRange']>, string> = {
  day: '1d',
  week: '7d',
  month: '30d',
  year: '365d',
};

/**
 * Keenable web search. Without an API key it uses the free keyless endpoint
 * (`/v1/search/public`), which Keenable asks clients to label with an app title;
 * with a key it uses `/v1/search`. Search only: Keenable fetch is not wired here.
 */
export class KeenableProvider extends JsonSearchProvider {
  readonly id = 'keenable' as const;

  protected readonly service = 'Keenable';
  protected readonly requiredKeyEnv = undefined;
  protected override readonly limit = MAX_RESULTS_LIMIT;

  protected request(params: NormalizedSearch, provider: ResolvedProvider, apiKey: string) {
    const { includeDomains: domains, excludeDomains } = params;
    const body: Record<string, unknown> = {
      query: params.query,
      max_results: params.maxResults,
      // Short-lived card URLs would go stale in stored results.
      disable_cards: true,
    };
    if (params.timeRange) body.published_after = PUBLISHED_AFTER[params.timeRange];
    if (domains.length === 1) body.site = domains[0];
    if (domains.length > 1) {
      body.query = `${params.query} ${domains.map((domain) => `site:${domain}`).join(' OR ')}`;
    }
    if (excludeDomains.length) body.exclude_domains = excludeDomains;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...provider.headers,
    };
    if (apiKey) headers['X-API-Key'] = apiKey;
    else headers['X-Keenable-Title'] = APP_TITLE;

    const path = apiKey ? '/v1/search' : '/v1/search/public';
    return {
      url: `${provider.baseUrl.replace(/\/$/, '')}${path}`,
      headers,
      body: JSON.stringify(body),
    };
  }
}
