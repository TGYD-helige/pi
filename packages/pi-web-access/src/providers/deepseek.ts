import { ValidationError } from '@amaster.ai/pi-shared';
import { readImageAsBase64 } from '../utils/image.js';
import type {
  FetchResponse,
  ImageSearchParams,
  ResolvedProvider,
  SearchResponse,
  SearchResult,
} from './base.js';
import { BaseProvider, timeoutSignal } from './base.js';
import { providerTimeoutMs, records, requestJson, v1ToolUrl } from './http.js';
import {
  cappedSources,
  type NormalizedSearch,
  type SearchPage,
  searchTimeWindow,
} from './search-results.js';

export class DeepSeekProvider extends BaseProvider {
  readonly id = 'deepseek' as const;

  private async post<T>(
    endpoint: 'search' | 'fetch',
    body: unknown,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = v1ToolUrl(provider.baseUrl, endpoint);
    return requestJson<T>(provider, signal, { name: `DeepSeek ${endpoint}`, url, body });
  }

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    let query = params.query;
    if (params.includeDomains.length) {
      query += ` ${params.includeDomains.map((domain) => `site:${domain}`).join(' OR ')}`;
    }
    if (params.excludeDomains.length) {
      query += ` ${params.excludeDomains.map((domain) => `-site:${domain}`).join(' ')}`;
    }
    if (params.timeRange) query += ` after:${searchTimeWindow(params.timeRange).start}`;
    if (!params.query.trim() || Array.from(query).length > 128) {
      throw new ValidationError(
        'DeepSeek search query must contain 1–128 Unicode characters, including filters.',
        'invalid_request',
      );
    }
    const count = params.maxResults ?? 5;
    if (!Number.isInteger(count) || count < 1 || count > 50) {
      throw new ValidationError(
        'DeepSeek search maxResults must be an integer between 1 and 50.',
        'invalid_request',
      );
    }
    const data = await this.post<{
      results: Array<{
        title: string;
        url: string;
        summary: string;
        snippet: string;
        rerank_score: number;
      }>;
    }>('search', { query, count, need_content: false }, provider, signal);
    if (
      !Array.isArray(data?.results) ||
      data.results.some(
        (result) =>
          !result ||
          typeof result.title !== 'string' ||
          typeof result.url !== 'string' ||
          typeof result.summary !== 'string' ||
          typeof result.snippet !== 'string' ||
          !Number.isFinite(result.rerank_score),
      )
    )
      throw new ValidationError(
        'DeepSeek search returned an invalid response.',
        'invalid_response',
      );
    return {
      results: data.results.map((result) => ({
        title: result.title,
        url: result.url,
        content: result.summary || result.snippet || '',
        score: result.rerank_score,
      })),
    };
  }

  override async imageSearch(
    params: ImageSearchParams,
    provider: ResolvedProvider,
    signal?: AbortSignal,
    cwd?: string,
  ): Promise<SearchResponse> {
    const deadline = timeoutSignal(providerTimeoutMs(provider), signal);
    const { query, image: reference } = params;
    if (
      query === undefined
        ? !reference
        : !query.trim() || query.length > 20000 || Array.from(query).length > 10000
    ) {
      throw new ValidationError(
        'Supply a 1–10,000 character query or a reference image.',
        'invalid_request',
      );
    }
    if (reference && ('url' in reference || 'base64' in reference)) {
      throw new ValidationError(
        'Save the image in the workspace first, then supply image.path.',
        'invalid_request',
      );
    }
    const region = reference?.region;
    if (region) {
      const { x_min = 0, y_min = 0, x_max = 1, y_max = 1 } = region;
      if (
        !(0 <= x_min && x_min < x_max && x_max <= 1 && 0 <= y_min && y_min < y_max && y_max <= 1)
      ) {
        throw new ValidationError(
          'Image region requires 0 ≤ min < max ≤ 1 on both axes.',
          'invalid_request',
        );
      }
    }
    const image = reference
      ? { base64: await readImageAsBase64(reference.path, cwd, deadline), region }
      : undefined;
    deadline.throwIfAborted();
    const type = image ? 'image_to_image' : 'text_to_image';
    const data = await this.post<{
      type: string;
      results: Array<{
        title: string;
        url: string;
        rerank_score: number;
        image: {
          image_alt: string;
          url: string | null;
          originurl?: string;
          thumbnail_url: string | null;
        };
      }>;
    }>('search', { type, query, image }, provider, deadline);
    if (data?.type !== type) {
      throw new ValidationError('Unexpected DeepSeek image search response.', 'invalid_response');
    }
    const results: SearchResult[] = [];
    for (const row of records(data.results)) {
      const image = row.image;
      const url = image?.url || image?.originurl || image?.thumbnail_url;
      if (!url) continue;
      const title = image.image_alt || row.title;
      if (typeof url !== 'string' || typeof title !== 'string' || typeof row.url !== 'string') {
        throw new ValidationError('Invalid DeepSeek image search result.', 'invalid_response');
      }
      results.push({ title, url, content: `Source: ${row.url}`, score: row.rerank_score });
    }
    return { provider: this.id, query: query ?? 'Reference image', ...cappedSources(results, 20) };
  }

  override async fetch(
    url: string,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<FetchResponse> {
    const data = await this.post<{ title: string; content: string }>(
      'fetch',
      { url },
      provider,
      signal,
    );
    if (typeof data?.content !== 'string' || !data.content.trim()) {
      throw new ValidationError('DeepSeek fetch returned no page content.', 'invalid_response');
    }
    return {
      url,
      title: typeof data.title === 'string' ? data.title || url : url,
      content: data.content,
    };
  }
}
