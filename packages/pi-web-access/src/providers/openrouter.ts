import type { FetchResponse, ResolvedProvider } from './base.js';
import { BaseProvider, searchMessages } from './base.js';
import { type ChatResponse, chatMessage, chatSearchResponse } from './chat.js';
import { requestJson } from './http.js';
import type { NormalizedSearch, SearchPage } from './search-results.js';

export class OpenRouterProvider extends BaseProvider {
  readonly id = 'openrouter' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const url = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const tool: Record<string, unknown> = { type: 'openrouter:web_search' };
    const toolParams: Record<string, unknown> = {};
    if (params.maxResults) toolParams.max_results = params.limit;
    if (params.includeDomains.length) toolParams.allowed_domains = params.includeDomains;
    if (params.excludeDomains.length) toolParams.excluded_domains = params.excludeDomains;
    if (Object.keys(toolParams).length > 0) tool.parameters = toolParams;

    const body = {
      model: provider.model ?? 'openai/gpt-4.1-mini',
      messages: searchMessages(params.query),
      tools: [tool],
    };
    const data = await requestJson<ChatResponse>(provider, signal, {
      name: 'OpenRouter',
      url,
      body,
    });
    return chatSearchResponse(data);
  }

  override async fetch(
    targetUrl: string,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<FetchResponse> {
    const url = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const body = {
      model: provider.model ?? 'openai/gpt-4.1-mini',
      messages: [
        { role: 'user', content: `Fetch and return the full content of this URL: ${targetUrl}` },
      ],
      tools: [{ type: 'openrouter:web_fetch' }],
    };
    const data = await requestJson<ChatResponse>(provider, signal, {
      name: 'OpenRouter',
      url,
      body,
    });
    return { url: targetUrl, title: targetUrl, content: chatMessage(data).content };
  }
}
