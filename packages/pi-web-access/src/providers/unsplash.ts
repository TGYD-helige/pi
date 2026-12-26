import type { ImageSearchParams, ResolvedProvider, SearchResponse, SearchResult } from './base.js';
import { BaseProvider, textImageQuery } from './base.js';
import { records, requestJson } from './http.js';
import { cappedSources } from './search-results.js';

const PER_PAGE = 10;

interface UnsplashPhoto {
  alt_description?: string | null;
  description?: string | null;
  urls?: { regular?: string };
  links?: { html?: string };
  user?: { name?: string };
}

export class UnsplashProvider extends BaseProvider {
  readonly id = 'unsplash' as const;

  override async imageSearch(
    params: ImageSearchParams,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchResponse> {
    const query = textImageQuery(params);
    const url = new URL(`${provider.baseUrl.replace(/\/$/, '')}/search/photos`);
    url.searchParams.set('query', query);
    url.searchParams.set('per_page', String(PER_PAGE));

    const data = await requestJson<{ results?: UnsplashPhoto[] }>(provider, signal, {
      name: 'Unsplash',
      url,
      headers: (key) => ({ Authorization: `Client-ID ${key}`, ...provider.headers }),
    });
    const results: SearchResult[] = [];
    for (const photo of records(data.results)) {
      const imageUrl = photo.urls?.regular;
      if (!imageUrl) continue;
      const attribution = [
        photo.user?.name ? `Photo by ${photo.user.name} on Unsplash` : null,
        photo.links?.html ?? null,
      ]
        .filter(Boolean)
        .join(' — ');
      results.push({
        title: photo.alt_description ?? photo.description ?? 'Unsplash photo',
        url: imageUrl,
        content: attribution,
      });
    }

    return {
      provider: provider.id,
      query,
      ...cappedSources(results, PER_PAGE),
    };
  }
}
