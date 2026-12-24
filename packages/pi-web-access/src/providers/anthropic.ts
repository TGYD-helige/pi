import { providerDefaults } from '../config.js';
import type { FetchResponse, ResolvedProvider } from './base.js';
import { BaseProvider, SEARCH_SYSTEM_PROMPT, searchInput } from './base.js';
import { records, requestJson } from './http.js';
import type { NormalizedSearch, SearchPage } from './search-results.js';

function anthropicHeaders(provider: ResolvedProvider) {
  return (key: string) => ({
    'x-api-key': key,
    'anthropic-version': '2023-06-01',
    ...provider.headers,
  });
}

export class AnthropicProvider extends BaseProvider {
  readonly id = 'anthropic' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const url = `${provider.baseUrl.replace(/\/$/, '')}/messages`;
    const tool: Record<string, unknown> = { type: 'web_search_20250305', name: 'web_search' };
    if (params.includeDomains.length) tool.allowed_domains = params.includeDomains;
    else if (params.excludeDomains.length) tool.blocked_domains = params.excludeDomains;
    if (params.maxResults) tool.max_uses = params.limit;

    const body = {
      model: provider.model ?? providerDefaults.anthropic.model,
      max_tokens: 4096,
      system: SEARCH_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: searchInput(params.query) }],
      tools: [tool],
    };
    const data = await requestJson<{
      content: Array<{
        type: string;
        text?: string;
        citations?: Array<{ url?: string; title?: string; cited_text?: string }>;
      }>;
    }>(provider, signal, {
      name: 'Anthropic',
      url,
      body,
      headers: anthropicHeaders(provider),
    });

    let answer = '';
    const results: SearchPage['results'] = [];
    const seenUrls = new Set<string>();
    for (const block of records(data.content)) {
      if (block.type !== 'text') continue;
      if (typeof block.text === 'string') answer += block.text;
      for (const cite of records(block.citations ?? [])) {
        if (cite.url && seenUrls.has(cite.url)) continue;
        if (cite.url) seenUrls.add(cite.url);
        results.push({ title: cite.title, url: cite.url, content: cite.cited_text });
      }
    }

    return { answer: answer || undefined, results };
  }

  override async fetch(
    targetUrl: string,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<FetchResponse> {
    const url = `${provider.baseUrl.replace(/\/$/, '')}/messages`;
    const body = {
      model: provider.model ?? providerDefaults.anthropic.model,
      max_tokens: 4096,
      messages: [
        { role: 'user', content: `Please fetch and return the full content at: ${targetUrl}` },
      ],
      tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }],
    };
    const data = await requestJson<{ content: Array<{ type: string; text?: string }> }>(
      provider,
      signal,
      {
        name: 'Anthropic',
        url,
        body,
        headers: anthropicHeaders(provider),
      },
    );
    let content = '';
    for (const block of records(data.content)) {
      if (block.type === 'text' && block.text) content += block.text;
    }

    return { url: targetUrl, title: targetUrl, content };
  }
}
