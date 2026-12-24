import { providerDefaults } from '../config.js';
import type { FetchResponse, ResolvedProvider, SearchResult } from './base.js';
import { BaseProvider, SEARCH_SYSTEM_PROMPT, searchInput } from './base.js';
import { outputText } from './chat.js';
import { records, requestJson } from './http.js';
import type { NormalizedSearch, SearchPage } from './search-results.js';

export class PerplexityProvider extends BaseProvider {
  readonly id = 'perplexity' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const url = `${provider.baseUrl.replace(/\/$/, '')}/v1/agent`;
    const tool: Record<string, unknown> = { type: 'web_search', search_context_size: 'high' };
    const filters: Record<string, unknown> = {};
    if (params.includeDomains.length) filters.search_domain_filter = params.includeDomains;
    if (params.excludeDomains.length)
      filters.search_domain_filter = params.excludeDomains.map((d) => `-${d}`);
    if (params.timeRange) filters.search_recency_filter = params.timeRange;
    if (Object.keys(filters).length > 0) tool.filters = filters;

    const body = {
      model: provider.model ?? providerDefaults.perplexity.model,
      instructions: SEARCH_SYSTEM_PROMPT,
      input: searchInput(params.query),
      tools: [tool],
    };
    const data = await requestJson<{
      output: Array<{
        type: string;
        results?: Array<{ title: string; url: string; snippet: string }>;
        content?: Array<{ type: string; text: string }>;
      }>;
    }>(provider, signal, { name: 'Perplexity', url, body });

    let answer: string | undefined;
    const results: SearchResult[] = [];
    for (const item of records(data.output)) {
      if (item.type === 'search_results') {
        for (const r of records(item.results))
          results.push({ title: r.title, url: r.url, content: r.snippet });
      }
      if (item.type === 'message' && item.content) {
        answer = outputText(item.content);
      }
    }

    return { answer, results };
  }

  override async fetch(
    targetUrl: string,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<FetchResponse> {
    const url = `${provider.baseUrl.replace(/\/$/, '')}/v1/agent`;
    const body = {
      model: provider.model ?? providerDefaults.perplexity.model,
      input: `Fetch and summarize the content of this URL: ${targetUrl}`,
      tools: [{ type: 'fetch_url' }],
      instructions: 'Fetch the URL and return its full content.',
    };
    const data = await requestJson<{
      output: Array<{
        type: string;
        contents?: Array<{ url: string; title: string; snippet: string }>;
        content?: Array<{ type: string; text: string }>;
      }>;
    }>(provider, signal, { name: 'Perplexity', url, body });

    let content = '';
    let title = targetUrl;
    for (const item of records(data.output)) {
      if (item.type === 'fetch_url_results') {
        const first = records(item.contents)[0];
        if (first) {
          title = first.title || targetUrl;
          content = first.snippet;
        }
      }
      if (item.type === 'message' && item.content) {
        const text = outputText(item.content);
        if (text) content = text;
      }
    }

    return { url: targetUrl, title, content };
  }
}
