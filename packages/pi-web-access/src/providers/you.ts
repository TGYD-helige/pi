import type { FetchResponse, ResolvedProvider } from './base.js';
import { BaseProvider } from './base.js';
import { isRecord, requestJson } from './http.js';
import { mapSources, type NormalizedSearch, type SearchPage } from './search-results.js';

export class YouProvider extends BaseProvider {
  readonly id = 'you' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const body: Record<string, unknown> = {
      query: params.query,
      count: params.limit,
    };
    if (params.topic === 'news') body.freshness = 'week';
    else if (params.timeRange) body.freshness = params.timeRange;
    if (params.includeDomains.length) body.include_domains = params.includeDomains;
    if (params.excludeDomains.length) body.exclude_domains = params.excludeDomains;

    const url = `${provider.baseUrl.replace(/\/$/, '')}/v1/search`;
    const data = await requestJson(provider, signal, {
      name: 'You.com',
      url,
      body,
      headers: (key) => ({
        'X-API-Key': key,
        ...provider.headers,
      }),
    });
    const group = isRecord(data.results) ? data.results : undefined;
    const project = (row: Record<string, unknown>) => ({
      title: row.title,
      url: row.url,
      content:
        (Array.isArray(row.snippets) &&
          row.snippets.filter((s) => typeof s === 'string').join('\n')) ||
        row.description,
    });
    const results = mapSources(group && (group.web ?? []), project);
    if (params.topic === 'news' && group?.news !== undefined)
      return {
        results: [...mapSources(group.news, project), ...results],
      };
    return { results };
  }

  override async fetch(
    url: string,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<FetchResponse> {
    const endpoint = `${provider.baseUrl.replace(/\/$/, '')}/v1/contents`;
    const body = { urls: [url], formats: ['markdown'] };
    const data = await requestJson<
      Array<{
        url: string;
        title?: string;
        markdown?: string | null;
      }>
    >(provider, signal, {
      name: 'You.com Contents',
      url: endpoint,
      body,
      array: true,
      headers: (key) => ({
        'X-API-Key': key,
        ...provider.headers,
      }),
    });

    const result = data[0];
    if (!result || result.markdown == null) {
      throw new Error(`You.com failed to extract ${url}`);
    }

    return { url: result.url, title: result.title ?? url, content: result.markdown };
  }
}
