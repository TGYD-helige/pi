import type { FetchResponse, ResolvedProvider } from './base.js';
import { BaseProvider } from './base.js';
import { providerError, records, requestJson } from './http.js';
import { mapSources, type NormalizedSearch, type SearchPage } from './search-results.js';

export class TavilyProvider extends BaseProvider {
  readonly id = 'tavily' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const body: Record<string, unknown> = {
      query: params.query,
      max_results: params.limit,
      include_answer: true,
    };
    if (params.topic) body.topic = params.topic;
    if (params.timeRange) body.time_range = params.timeRange;
    if (params.includeDomains.length) body.include_domains = params.includeDomains;
    if (params.excludeDomains.length) body.exclude_domains = params.excludeDomains;

    const url = `${provider.baseUrl.replace(/\/$/, '')}/search`;
    const data = await requestJson(provider, signal, { name: 'Tavily', url, body });
    const results = mapSources(data.results, (row) => ({
      title: row.title,
      url: row.url,
      content: row.content,
      score: row.score,
    }));
    return {
      query: typeof data.query === 'string' ? data.query : params.query,
      answer: typeof data.answer === 'string' ? data.answer : undefined,
      results,
    };
  }

  override async fetch(
    url: string,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<FetchResponse> {
    const endpoint = `${provider.baseUrl.replace(/\/$/, '')}/extract`;
    const body = { urls: [url], format: 'markdown' };
    const data = await requestJson<{
      results: Array<{ url: string; raw_content: string }>;
      failed_results: Array<{ url: string; error: string }>;
    }>(provider, signal, { name: 'Tavily Extract', url: endpoint, body });

    const err = records(data.failed_results ?? [])[0];
    if (err) {
      throw providerError('Tavily Extract', 'Tavily failed to extract the page.', err);
    }

    const result = records(data.results)[0];
    if (!result) throw new Error('Tavily Extract returned no results');

    return { url: result.url, title: url, content: result.raw_content };
  }
}
