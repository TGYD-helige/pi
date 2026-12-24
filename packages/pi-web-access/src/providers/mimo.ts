import { providerDefaults } from '../config.js';
import type { ResolvedProvider } from './base.js';
import { BaseProvider, searchMessages } from './base.js';
import { type ChatResponse, chatSearchResponse } from './chat.js';
import { requestJson } from './http.js';
import type { NormalizedSearch, SearchPage } from './search-results.js';

export class MimoProvider extends BaseProvider {
  readonly id = 'mimo' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const url = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const body = {
      model: provider.model ?? providerDefaults.mimo.model,
      messages: searchMessages(params.query),
      tools: [{ type: 'web_search', max_keyword: 3, force_search: true }],
      max_completion_tokens: 2048,
      temperature: 1.0,
      top_p: 0.95,
      stream: false,
      thinking: { type: 'disabled' },
    };
    const data = await requestJson<ChatResponse>(provider, signal, {
      name: 'Mimo',
      url,
      body,
      headers: (key) => ({ 'api-key': key, ...provider.headers }),
    });
    return chatSearchResponse(data);
  }
}
