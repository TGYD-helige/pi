import { ValidationError } from '@amaster.ai/pi-shared';
import { providerDefaults } from '../config.js';
import type { ResolvedProvider } from './base.js';
import { BaseProvider, SEARCH_SYSTEM_PROMPT, searchInput } from './base.js';
import { records, requestJson } from './http.js';
import { type NormalizedSearch, normalizeHost, type SearchPage } from './search-results.js';

export class GeminiProvider extends BaseProvider {
  readonly id = 'gemini' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const model = provider.model ?? providerDefaults.gemini.model;
    const url = `${provider.baseUrl.replace(/\/$/, '')}/models/${model}:generateContent`;
    const body = {
      systemInstruction: { parts: [{ text: SEARCH_SYSTEM_PROMPT }] },
      contents: [{ parts: [{ text: searchInput(params.query) }] }],
      tools: [{ google_search: {} }],
    };
    const data = await requestJson<{
      candidates: Array<{
        content: { parts: Array<{ text: string }> };
        groundingMetadata?: { groundingChunks?: Array<{ web?: { uri: string; title: string } }> };
      }>;
    }>(provider, signal, {
      name: 'Gemini',
      url,
      body,
      headers: (key) => ({
        'x-goog-api-key': key,
        ...provider.headers,
      }),
    });
    const candidate = records(data.candidates)[0];
    if (!candidate?.content)
      throw new ValidationError('Gemini API returned empty response', 'invalid_response');

    const answer = records(candidate.content.parts)
      .map((p) => p.text)
      .join('');
    const results = records(candidate.groundingMetadata?.groundingChunks ?? []).flatMap(
      ({ web }) => {
        if (!web) return [];
        const source = { title: web.title, url: web.uri };
        const url = typeof web.uri === 'string' ? URL.parse(web.uri) : null;
        if (
          url?.hostname === 'vertexaisearch.cloud.google.com' &&
          url.pathname.startsWith('/grounding-api-redirect/')
        ) {
          const host = typeof web.title === 'string' ? normalizeHost(web.title) : '';
          return [{ ...source, redirectHost: host }];
        }
        return [source];
      },
    );

    return { answer, results };
  }
}
