import { BaseProvider, type ResolvedProvider, type SearchParams } from './base.js';
import { requestJson } from './http.js';
import { type NormalizedSearch, type SearchPage, snippetResults } from './search-results.js';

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
export class KeenableProvider extends BaseProvider {
  readonly id = 'keenable' as const;

  protected override readonly resultCap = MAX_RESULTS_LIMIT;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const { includeDomains: domains, excludeDomains } = params;
    const body: Record<string, unknown> = {
      query: params.query,
      max_results: params.limit,
      // Short-lived card URLs would go stale in stored results.
      disable_cards: true,
    };
    if (params.timeRange) body.published_after = PUBLISHED_AFTER[params.timeRange];
    if (domains.length === 1) body.site = domains[0];
    if (domains.length > 1) {
      body.query = `${params.query} ${domains.map((domain) => `site:${domain}`).join(' OR ')}`;
    }
    if (excludeDomains.length) body.exclude_domains = excludeDomains;

    const path = provider.apiKey ? '/v1/search' : '/v1/search/public';
    const data = await requestJson(provider, signal, {
      name: 'Keenable',
      url: `${provider.baseUrl.replace(/\/$/, '')}${path}`,
      body,
      headers: (key) => {
        const headers: Record<string, string> = { ...provider.headers };
        if (key) headers['X-API-Key'] = key;
        else headers['X-Keenable-Title'] = APP_TITLE;
        return headers;
      },
    });
    return { results: snippetResults(data.results) };
  }
}
