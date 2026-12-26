import { ValidationError } from '@amaster.ai/pi-shared';
import type { BuiltInProviderId, ProviderConfig } from '../types.js';
import {
  type NormalizedSearch,
  normalizeSearch,
  type SearchPage,
  selectSources,
} from './search-results.js';

// ─── Shared constants for LLM-based providers ────────────────────────────────

export const SEARCH_SYSTEM_PROMPT = 'You are an assistant for performing a web search tool use';

export function getEnvironmentContext(): string {
  const now = new Date();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const date = now.toISOString().split('T')[0];
  return `[Current date: ${date}, Timezone: ${tz}]`;
}

export function searchInput(query: string): string {
  return `${getEnvironmentContext()}\n\n${query}`;
}

export function searchMessages(query: string) {
  return [
    { role: 'system' as const, content: SEARCH_SYSTEM_PROMPT },
    { role: 'user' as const, content: searchInput(query) },
  ];
}

/** Compose caller cancellation with a request timeout — either one aborts the request. */
export function timeoutSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// ─── Provider contract types ─────────────────────────────────────────────────

export interface ResolvedProvider extends ProviderConfig {
  id: BuiltInProviderId;
  baseUrl: string;
  timeoutMs?: number;
}

export interface SearchParams {
  query: string;
  maxResults?: number;
  topic?: 'general' | 'news';
  timeRange?: 'day' | 'week' | 'month' | 'year';
  includeDomains?: string[];
  excludeDomains?: string[];
}

export interface SearchResult {
  title: string;
  url: string;
  content: string;
  score?: number;
}

export interface SearchResponse {
  truncated?: boolean;
  provider: string;
  query: string;
  answer?: string | undefined;
  results: SearchResult[];
}

export interface FetchResponse {
  truncated?: boolean;
  url: string;
  title: string;
  content: string;
}

export type ImageSearchParams =
  | { query: string; image?: never }
  | {
      query?: string;
      image: {
        path: string;
        region?: Partial<Record<'x_min' | 'x_max' | 'y_min' | 'y_max', number>>;
      };
    };

export function textImageQuery(params: ImageSearchParams) {
  if (params.image) {
    throw new ValidationError(
      'Set imageSearch.provider to deepseek for reverse image search.',
      'invalid_request',
    );
  }
  return params.query;
}

// ─── Provider interface & base class ─────────────────────────────────────────

export interface WebProvider {
  readonly id: BuiltInProviderId;
  search(
    params: SearchParams,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchResponse>;
  fetch(url: string, provider: ResolvedProvider, signal?: AbortSignal): Promise<FetchResponse>;
  imageSearch(
    params: ImageSearchParams,
    provider: ResolvedProvider,
    signal?: AbortSignal,
    cwd?: string,
  ): Promise<SearchResponse>;
}

export abstract class BaseProvider implements WebProvider {
  abstract readonly id: BuiltInProviderId;

  protected readonly resultCap: number = Infinity;

  async search(
    params: SearchParams,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchResponse> {
    const normalized = normalizeSearch(params, this.resultCap);
    const response = await this.runSearch(normalized, provider, signal);
    signal?.throwIfAborted();
    return {
      provider: this.id,
      query: response.query ?? params.query,
      ...(response.answer !== undefined ? { answer: response.answer } : {}),
      results: selectSources(response.results, normalized),
    };
  }

  protected async runSearch(
    _params: NormalizedSearch,
    _provider: ResolvedProvider,
    _signal?: AbortSignal,
  ): Promise<SearchPage> {
    throw new ValidationError(`${this.id} does not support web_search.`, 'configuration_error');
  }

  async fetch(
    _url: string,
    _provider: ResolvedProvider,
    _signal?: AbortSignal,
  ): Promise<FetchResponse> {
    throw new ValidationError(`${this.id} does not support web_fetch.`, 'configuration_error');
  }

  async imageSearch(
    _params: ImageSearchParams,
    _provider: ResolvedProvider,
    _signal?: AbortSignal,
    _cwd?: string,
  ): Promise<SearchResponse> {
    throw new ValidationError(`${this.id} does not support image_search.`, 'configuration_error');
  }
}
