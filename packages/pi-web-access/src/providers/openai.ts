import { providerDefaults } from '../config.js';
import type { ResolvedProvider, SearchResult } from './base.js';
import { BaseProvider, SEARCH_SYSTEM_PROMPT, searchInput } from './base.js';
import { providerError, records, requestJson } from './http.js';
import type { NormalizedSearch, SearchPage } from './search-results.js';

const VARIANTS = {
  openai: 'OpenAI',
  dashscope: 'DashScope',
} as const;

export interface ResponsesApiStatus {
  status?: string;
  error?: { message?: string } | null;
}

export class OpenAIProvider extends BaseProvider {
  constructor(readonly id: keyof typeof VARIANTS = 'openai') {
    super();
  }

  protected get defaultModel() {
    return providerDefaults[this.id].model;
  }

  /** POST the Responses API with shared auth, HTTP-error, and failed-status handling. */
  protected async postResponses<T extends ResponsesApiStatus>(
    provider: ResolvedProvider,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const name = VARIANTS[this.id];
    const url = `${provider.baseUrl.replace(/\/$/, '')}/responses`;
    const data = await requestJson<T>(provider, signal, { name, url, body });
    if (data.status === 'failed') {
      console.error(`[pi-web-access] ${name} response failed`);
      throw providerError(name, `${name} API response failed.`, data.error);
    }
    return data;
  }

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const name = VARIANTS[this.id];

    const tool: Record<string, unknown> = { type: 'web_search' };
    // DashScope's Responses API supports only basic web_search; domain filters are unsupported.
    if (this.id !== 'dashscope' && (params.includeDomains.length || params.excludeDomains.length)) {
      const filters: Record<string, unknown> = {};
      if (params.includeDomains.length) filters.allowed_domains = params.includeDomains;
      if (params.excludeDomains.length) filters.blocked_domains = params.excludeDomains;
      tool.filters = filters;
    }

    const data = await this.postResponses<{
      status?: string;
      error?: { message?: string } | null;
      incomplete_details?: { reason?: string } | null;
      output?: Array<{
        type: string;
        status?: string;
        content?: Array<{
          type: string;
          text: string;
          annotations?: Array<{ type: string; url?: string; title?: string }>;
        }>;
        action?: { type: string; url?: string };
      }>;
    }>(
      provider,
      {
        model: provider.model ?? this.defaultModel,
        instructions: SEARCH_SYSTEM_PROMPT,
        input: searchInput(params.query),
        tools: [tool],
      },
      signal,
    );

    let answer = '';
    const results: SearchResult[] = [];
    const seen = new Map<string, SearchResult>();
    const addResult = (title: string, url: string) => {
      const existing = seen.get(url);
      if (existing) {
        // Annotations carry real titles but arrive after web_search_call items.
        if (existing.title === existing.url && title !== url) existing.title = title;
        return;
      }
      const result: SearchResult = { title, url, content: '' };
      seen.set(url, result);
      results.push(result);
    };

    for (const item of records(data.output)) {
      if (item.type === 'message' && item.content) {
        for (const block of records(item.content)) {
          if (block.type === 'output_text') {
            answer += block.text;
            if (block.annotations) {
              for (const ann of records(block.annotations)) {
                if (ann.type === 'url_citation')
                  addResult(ann.title ?? ann.url ?? '', ann.url ?? '');
              }
            }
          }
        }
      }
      // Preserve sources from opened pages when no citation annotations are returned.
      if (
        item.type === 'web_search_call' &&
        item.status !== 'failed' &&
        item.action?.type === 'open_page' &&
        typeof item.action.url === 'string'
      ) {
        const url = item.action.url.split('#ws_call_id=')[0]!;
        addResult(url, url);
      }
    }

    if (!answer && data.status && data.status !== 'completed') {
      const status = data.status === 'incomplete' ? 'incomplete' : 'unknown';
      const reason = ['max_output_tokens', 'content_filter'].includes(
        data.incomplete_details?.reason ?? '',
      )
        ? data.incomplete_details!.reason
        : 'unknown';
      console.error(`[pi-web-access] ${name} response ${status}: ${reason}`);
      throw new Error(`${name} API response did not produce an answer (status: ${status}).`);
    }

    if (!answer) {
      console.error(`[pi-web-access] ${name} response returned no answer`);
    }

    return {
      answer: answer || undefined,
      results,
    };
  }
}
