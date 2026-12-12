import { readErrorBodyText } from '@amaster.ai/pi-shared';
import type { ResolvedProvider, SearchParams, SearchResponse, SearchResult } from './base.js';
import { BaseProvider, timeoutSignal } from './base.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const APP_TITLE = 'pi-web-access';
/** Keenable accepts 1 to 50 results per search. */
const MAX_RESULTS_LIMIT = 50;
const PUBLISHED_AFTER: Record<NonNullable<SearchParams['timeRange']>, string> = {
  day: '1d',
  week: '7d',
  month: '30d',
  year: '365d',
};

/**
 * Keenable web search. Without an API key it uses the free keyless endpoint
 * (`/v1/search/public`), which Keenable asks clients to label with an app title;
 * with a key it uses `/v1/search`. Search only: Keenable fetch is not wired here.
 */
export class KeenableProvider extends BaseProvider {
  readonly id = 'keenable' as const;

  override async search(
    params: SearchParams,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchResponse> {
    const body: Record<string, unknown> = {
      query: params.query,
      max_results: Math.min(Math.max(params.maxResults ?? 5, 1), MAX_RESULTS_LIMIT),
      // Short-lived card URLs would go stale in stored results.
      disable_cards: true,
    };
    if (params.timeRange) body.published_after = PUBLISHED_AFTER[params.timeRange];
    // Keenable's `site` filter takes one site, so only a single include domain maps to it.
    if (params.includeDomains?.length === 1) body.site = params.includeDomains[0];
    if (params.excludeDomains?.length) body.exclude_domains = params.excludeDomains;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...provider.headers,
    };
    if (provider.apiKey) headers['X-API-Key'] = provider.apiKey;
    else headers['X-Keenable-Title'] = APP_TITLE;

    const path = provider.apiKey ? '/v1/search' : '/v1/search/public';
    const response = await fetch(`${provider.baseUrl.replace(/\/$/, '')}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: timeoutSignal(provider.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal),
    });

    if (!response.ok) {
      const text = await readErrorBodyText(response, 4096);
      throw Object.assign(
        new Error(
          text
            ? `Keenable API error ${response.status}: ${text}`
            : `Keenable API error ${response.status}.`,
        ),
        { status: response.status },
      );
    }

    const data = (await response.json()) as {
      query?: string;
      results?: Array<{ title?: string | null; url: string; snippet?: string | null }>;
    };

    const results: SearchResult[] = (data.results ?? []).map((item) => ({
      title: item.title || item.url,
      url: item.url,
      content: item.snippet ?? '',
    }));

    return { provider: provider.id, query: data.query ?? params.query, results };
  }
}
