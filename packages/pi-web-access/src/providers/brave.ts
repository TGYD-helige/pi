import type { ResolvedProvider } from './base.js';
import { BaseProvider } from './base.js';
import { isRecord, requestJson } from './http.js';
import { mapSources, type NormalizedSearch, type SearchPage } from './search-results.js';

export class BraveProvider extends BaseProvider {
  readonly id = 'brave' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const searchParams = new URLSearchParams();
    searchParams.set('q', params.query);
    searchParams.set('count', String(params.limit));

    if (params.topic === 'news') {
      searchParams.set('result_filter', 'news');
    }

    if (params.timeRange) {
      const freshnessMap: Record<string, string> = {
        day: 'pd',
        week: 'pw',
        month: 'pm',
        year: 'py',
      };
      searchParams.set('freshness', freshnessMap[params.timeRange]!);
    }

    const url = `${provider.baseUrl.replace(/\/$/, '')}/res/v1/web/search?${searchParams.toString()}`;
    const data = await requestJson(provider, signal, {
      name: 'Brave Search',
      url,
      headers: (key) => ({
        Accept: 'application/json',
        'Accept-Encoding': 'gzip',
        'X-Subscription-Token': key,
        ...provider.headers,
      }),
    });
    const section = params.topic === 'news' ? data.news : data.web;
    const rows = isRecord(section)
      ? section.results
      : section === undefined && isRecord(data.query)
        ? []
        : undefined;
    const results = mapSources(rows, (row) => ({
      title: row.title,
      url: row.url,
      content: row.description,
    }));
    const query =
      isRecord(data.query) && typeof data.query.original === 'string'
        ? data.query.original
        : params.query;
    return { query, results };
  }
}
