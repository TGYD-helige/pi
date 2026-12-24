import { ValidationError } from '@amaster.ai/pi-shared';
import { truncateHead, truncateLine } from '@earendil-works/pi-coding-agent';
import type { ResolvedProvider } from './base.js';
import { BaseProvider } from './base.js';
import { providerError, requestJson } from './http.js';
import type { NormalizedSearch, SearchPage } from './search-results.js';

export class CloudflareProvider extends BaseProvider {
  readonly id = 'cloudflare' as const;
  protected override readonly resultCap = 10;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    if (typeof provider.apiKey !== 'string' || !provider.apiKey.trim()) {
      throw new ValidationError(
        'Cloudflare API token not configured. Set CLOUDFLARE_API_TOKEN or providers.cloudflare.apiKey.',
        'configuration_error',
      );
    }
    if (typeof provider.accountId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(provider.accountId)) {
      throw new ValidationError(
        'Cloudflare account ID missing or invalid. Set CLOUDFLARE_ACCOUNT_ID or providers.cloudflare.accountId.',
        'configuration_error',
      );
    }
    if (
      typeof params.query !== 'string' ||
      !params.query.trim() ||
      [...params.query].length > 1024
    ) {
      throw new ValidationError(
        'Cloudflare search query must contain 1–1024 characters.',
        'invalid_request',
      );
    }
    const maxResults = params.maxResults ?? 5;
    if (!Number.isInteger(maxResults) || maxResults < 1) {
      throw new ValidationError(
        'Cloudflare maxResults must be a positive integer.',
        'invalid_request',
      );
    }
    const limit = params.limit;
    const searchProvider = provider.searchProvider ?? 'ceramic';
    if (!['ceramic', 'exa', 'linkup'].includes(searchProvider)) {
      throw new ValidationError(
        'Cloudflare searchProvider must be ceramic, exa, or linkup.',
        'configuration_error',
      );
    }
    const gatewayId = provider.gatewayId ?? 'default';
    if (typeof gatewayId !== 'string' || !gatewayId.trim())
      throw new ValidationError('Cloudflare gatewayId must not be empty.', 'configuration_error');
    if (
      provider.byokAlias !== undefined &&
      (typeof provider.byokAlias !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(provider.byokAlias))
    ) {
      throw new ValidationError(
        'Cloudflare byokAlias must contain 1–64 letters, digits, underscores, or hyphens.',
        'configuration_error',
      );
    }

    const data = await requestJson<{
      items?: Array<{ title: string; url: string; description?: string }>;
      success?: boolean;
      errors?: unknown[];
    }>(provider, signal, {
      name: 'Cloudflare search',
      url: `${provider.baseUrl.replace(/\/$/, '')}/accounts/${encodeURIComponent(provider.accountId)}/ai/websearch/`,
      body: {
        query: params.query,
        provider: searchProvider,
        limit,
        options: { gateway: { id: gatewayId } },
        ...(provider.byokAlias === undefined ? {} : { byokAlias: provider.byokAlias }),
      },
    });
    if (
      data.success === false ||
      (Array.isArray(data.errors) && data.errors.length > 0) ||
      (data.items !== undefined &&
        (!Array.isArray(data.items) ||
          data.items.some(
            (item) =>
              !item ||
              typeof item.title !== 'string' ||
              typeof item.url !== 'string' ||
              (item.description !== undefined && typeof item.description !== 'string'),
          )))
    ) {
      console.error('[pi-web-access] Cloudflare returned an invalid search response');
      if (Array.isArray(data.errors) && data.errors.length) {
        throw Object.assign(
          providerError(
            'Cloudflare search',
            'Cloudflare returned an invalid search response.',
            data,
          ),
          { errorCategory: 'invalid_response' },
        );
      }
      throw new ValidationError(
        'Cloudflare returned an invalid search response.',
        'invalid_response',
      );
    }
    return {
      results: (data.items ?? []).map((item) => ({
        title: truncateHead(truncateLine(item.title, 80).text, { maxBytes: 256, maxLines: 1 })
          .content,
        url: Buffer.byteLength(item.url) <= 2048 ? item.url : undefined,
        content: truncateHead(truncateLine(item.description ?? '', 600).text, {
          maxBytes: 2000,
          maxLines: 40,
        }).content,
      })),
    };
  }
}
