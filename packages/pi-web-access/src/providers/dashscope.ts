import type {
  FetchResponse,
  ImageSearchParams,
  ResolvedProvider,
  SearchResponse,
  SearchResult,
} from './base.js';
import { textImageQuery } from './base.js';
import { records } from './http.js';
import { OpenAIProvider, type ResponsesApiStatus } from './openai.js';
import { cappedSources } from './search-results.js';

// web_search_image returns a model-generated list; cap it as cheap insurance.
const MAX_IMAGE_RESULTS = 20;

interface ResponsesApiResult extends ResponsesApiStatus {
  output_text?: string;
  output?: Array<{ type: string; output?: unknown }>;
}

function responseItems(data: ResponsesApiResult) {
  if (data.output === undefined && typeof data.output_text === 'string') return [];
  return records(data.output);
}

export class DashscopeProvider extends OpenAIProvider {
  constructor() {
    super('dashscope');
  }

  override async fetch(
    targetUrl: string,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<FetchResponse> {
    const data = await this.postResponses<ResponsesApiResult>(
      provider,
      {
        model: provider.model ?? this.defaultModel,
        input: `Please fetch and return the full content at: ${targetUrl}`,
        tools: [{ type: 'web_search' }, { type: 'web_extractor' }],
      },
      signal,
    );

    const extracted: string[] = [];
    for (const item of responseItems(data)) {
      if (item.type === 'web_extractor_call' && typeof item.output === 'string' && item.output) {
        extracted.push(item.output);
      }
    }

    return {
      url: targetUrl,
      title: targetUrl,
      content: extracted.join('\n\n') || data.output_text || '',
    };
  }

  override async imageSearch(
    params: ImageSearchParams,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchResponse> {
    const query = textImageQuery(params);
    const data = await this.postResponses<ResponsesApiResult>(
      provider,
      {
        model: provider.model ?? this.defaultModel,
        input: query,
        tools: [{ type: 'web_search_image' }],
      },
      signal,
    );

    const results: SearchResult[] = [];
    for (const item of responseItems(data)) {
      if (item.type !== 'web_search_image_call' || typeof item.output !== 'string') continue;
      try {
        const images = JSON.parse(item.output) as Array<{ title?: string; url?: string }>;
        for (const image of images) {
          if (image.url) {
            results.push({ title: image.title ?? image.url, url: image.url, content: '' });
          }
        }
      } catch {
        // Ignore malformed image search tool output.
      }
    }

    return {
      provider: provider.id,
      query,
      answer: data.output_text || undefined,
      ...cappedSources(results, MAX_IMAGE_RESULTS),
    };
  }
}
