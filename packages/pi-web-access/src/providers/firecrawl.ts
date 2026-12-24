import { ValidationError } from '@amaster.ai/pi-shared';
import type { FetchResponse, ResolvedProvider } from './base.js';
import { BaseProvider } from './base.js';
import { isRecord, providerError, requestJson } from './http.js';
import { mapSources, type NormalizedSearch, type SearchPage } from './search-results.js';

// Map SearchParams.timeRange → Firecrawl `tbs` (query-date-range) value.
const TBS_MAP: Record<string, string> = {
  day: 'qdr:d',
  week: 'qdr:w',
  month: 'qdr:m',
  year: 'qdr:y',
};

/**
 * Firecrawl provider — https://docs.firecrawl.dev
 *
 * - search: POST /v2/search (grouped-by-source response, we use `web`)
 * - fetch:  POST /v2/scrape (markdown format, clean LLM-ready content)
 */
export class FirecrawlProvider extends BaseProvider {
  readonly id = 'firecrawl' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const body: Record<string, unknown> = {
      query: params.query,
      limit: params.limit,
      sources: [params.topic === 'news' ? 'news' : 'web'],
    };
    if (params.timeRange) body.tbs = TBS_MAP[params.timeRange];
    if (params.includeDomains.length) body.includeDomains = params.includeDomains;
    if (params.excludeDomains.length) body.excludeDomains = params.excludeDomains;

    const url = `${provider.baseUrl.replace(/\/$/, '')}/v2/search`;
    const data = await requestJson(provider, signal, { name: 'Firecrawl Search', url, body });
    if (data.success === false) {
      throw providerError('Firecrawl Search', 'Firecrawl Search failed.', data);
    }
    const news = params.topic === 'news';
    const group = isRecord(data.data) ? data.data : undefined;
    const results = mapSources(group && (group[news ? 'news' : 'web'] ?? []), (row) => ({
      title: row.title,
      url: row.url,
      content: news ? row.snippet : row.description,
    }));
    return { results };
  }

  override async fetch(
    url: string,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<FetchResponse> {
    const endpoint = `${provider.baseUrl.replace(/\/$/, '')}/v2/scrape`;
    const body = { url, formats: ['markdown'], onlyMainContent: true };
    const data = await requestJson<{
      success?: boolean;
      error?: string;
      data?: {
        markdown?: string;
        metadata?: { title?: string; sourceURL?: string };
      };
    }>(provider, signal, { name: 'Firecrawl Scrape', url: endpoint, body });

    if (data.success !== false && !isRecord(data.data))
      throw new ValidationError(
        'Firecrawl Scrape returned an invalid response.',
        'invalid_response',
      );
    if (data.success === false || !data.data) {
      throw providerError('Firecrawl Scrape', 'Firecrawl Scrape failed.', data);
    }

    const title = data.data.metadata?.title ?? url;
    const sourceUrl = data.data.metadata?.sourceURL ?? url;
    return { url: sourceUrl, title, content: data.data.markdown ?? '' };
  }
}
