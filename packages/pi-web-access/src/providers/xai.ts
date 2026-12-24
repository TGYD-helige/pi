import { ValidationError } from '@amaster.ai/pi-shared';
import { providerDefaults } from '../config.js';
import type { ResolvedProvider, SearchResponse } from './base.js';
import { BaseProvider, searchMessages } from './base.js';
import { type Annotation, citationSources, outputText } from './chat.js';
import { records, requestJson } from './http.js';
import { cappedSources, type NormalizedSearch, type SearchPage } from './search-results.js';

export interface XSearchParams {
  query: string;
  allowedHandles?: string[];
  excludedHandles?: string[];
  fromDate?: string;
  toDate?: string;
}

export class XaiProvider extends BaseProvider {
  readonly id = 'xai' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const tool: Record<string, unknown> = { type: 'web_search' };
    if (params.includeDomains.length) tool.filters = { allowed_domains: params.includeDomains };
    else if (params.excludeDomains.length)
      tool.filters = { excluded_domains: params.excludeDomains };

    return this.request(params.query, tool, provider, signal);
  }

  async xsearch(
    params: XSearchParams,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchResponse> {
    const tool: Record<string, unknown> = { type: 'x_search' };
    if (params.allowedHandles?.length) tool.allowed_x_handles = params.allowedHandles;
    else if (params.excludedHandles?.length) tool.excluded_x_handles = params.excludedHandles;
    if (params.fromDate) tool.from_date = params.fromDate;
    if (params.toDate) tool.to_date = params.toDate;

    const response = await this.request(params.query, tool, provider, signal);
    return {
      provider: this.id,
      query: params.query,
      ...response,
      ...cappedSources(response.results, 20),
    };
  }

  private async request(
    query: string,
    tool: Record<string, unknown>,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const url = `${provider.baseUrl.replace(/\/$/, '')}/responses`;
    const body = {
      model: provider.model ?? providerDefaults.xai.model,
      input: searchMessages(query),
      tools: [tool],
    };
    const data = await requestJson<{
      output: Array<{
        type: string;
        content?: Array<{ type: string; text: string; annotations?: Annotation[] }>;
      }>;
      citations?: Array<string | { url: string; title?: string }>;
    }>(provider, signal, { name: 'xAI', url, body });
    let answer = '';
    const results: SearchPage['results'] = [];
    const seen = new Set<unknown>();
    function add(source: SearchPage['results'][number]) {
      if (seen.has(source.url)) return;
      seen.add(source.url);
      results.push(source);
    }
    for (const item of records(data.output)) {
      if (item.type === 'message' && item.content) {
        answer = outputText(item.content);
        for (const block of item.content) {
          if (block.type === 'output_text')
            for (const source of citationSources(block.annotations)) add(source);
        }
      }
    }
    if (data.citations !== undefined && !Array.isArray(data.citations)) {
      throw new ValidationError('xAI returned invalid citations.', 'invalid_response');
    }
    for (const citation of data.citations ?? []) {
      add(
        typeof citation === 'string'
          ? { url: citation }
          : { url: citation?.url, title: citation?.title },
      );
    }

    return { answer: answer || undefined, results };
  }
}
