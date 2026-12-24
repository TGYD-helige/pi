import { ValidationError } from '@amaster.ai/pi-shared';
import type { FetchResponse, ResolvedProvider } from './base.js';
import { BaseProvider } from './base.js';
import { requestJson } from './http.js';
import { mapSources, type NormalizedSearch, type SearchPage } from './search-results.js';

const TIME_RANGE_MAP: Record<string, string> = {
  day: 'oneDay',
  week: 'oneWeek',
  month: 'oneMonth',
  year: 'oneYear',
};

export class ZaiProvider extends BaseProvider {
  readonly id = 'zai' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const url = `${provider.baseUrl.replace(/\/$/, '')}/api/paas/v4/web_search`;
    const body: Record<string, unknown> = {
      search_engine: 'search-prime',
      search_query: params.query,
    };
    if (params.maxResults) body.count = params.limit;
    if (params.timeRange)
      body.search_recency_filter = TIME_RANGE_MAP[params.timeRange] ?? 'noLimit';
    if (params.includeDomains.length === 1) body.search_domain_filter = params.includeDomains[0];

    const data = await requestJson(provider, signal, { name: 'Z.AI', url, body });
    const results = mapSources(data.search_result, (row) => ({
      title: row.title,
      url: row.link,
      content: row.content,
    }));
    return { results };
  }

  override async fetch(
    targetUrl: string,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<FetchResponse> {
    const endpoint = `${provider.baseUrl.replace(/\/$/, '')}/api/paas/v4/reader`;
    const body = { url: targetUrl, return_format: 'markdown', retain_images: false };
    const data = await requestJson<{
      reader_result: { content: string; title: string; url: string };
    }>(provider, signal, { name: 'Z.AI Reader', url: endpoint, body });
    if (typeof data.reader_result?.content !== 'string')
      throw new ValidationError('Z.AI Reader returned an invalid response.', 'invalid_response');
    return {
      url: data.reader_result.url ?? targetUrl,
      title: data.reader_result.title ?? targetUrl,
      content: data.reader_result.content,
    };
  }
}
