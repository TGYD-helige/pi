import { describe, expect, it } from 'vitest';
import { providerDefaults } from '../config.js';
import { BaseProvider, getProvider, providers } from '../providers/index.js';
import type { BuiltInProviderId } from '../types.js';

describe('BaseProvider', () => {
  class TestProvider extends BaseProvider {
    readonly id = 'tavily' as BuiltInProviderId;
  }

  it('search throws not supported by default', async () => {
    const provider = new TestProvider();
    await expect(provider.search({ query: 'test' }, { id: 'tavily', baseUrl: '' })).rejects.toThrow(
      'tavily does not support web_search',
    );
  });

  it('fetch throws not supported by default', async () => {
    const provider = new TestProvider();
    await expect(
      provider.fetch('https://example.com', { id: 'tavily', baseUrl: '' }),
    ).rejects.toThrow('tavily does not support web_fetch');
  });

  it('imageSearch throws not supported by default', async () => {
    const provider = new TestProvider();
    await expect(
      provider.imageSearch({ query: 'test' }, { id: 'tavily', baseUrl: '' }),
    ).rejects.toThrow('tavily does not support image_search');
  });
});

describe('getProvider registry', () => {
  const allIds = Object.keys(providerDefaults) as BuiltInProviderId[];

  it('returns a provider for every registered id', () => {
    expect(providers).toHaveLength(allIds.length);
    for (const id of allIds) {
      const provider = getProvider(id);
      expect(provider).toBeDefined();
      expect(provider!.id).toBe(id);
    }
  });

  it('returns undefined for unknown id', () => {
    const provider = getProvider('unknown' as BuiltInProviderId);
    expect(provider).toBeUndefined();
  });

  it('providers without fetch support throw on fetch', async () => {
    const fetchUnsupported: BuiltInProviderId[] = [
      'cloudflare',
      'brave',
      'keenable',
      'parallel',
      'searchapi',
      'tinyfish',
      'kimi',
      'mimo',
      'gemini',
      'xai',
      'openai',
      'unsplash',
    ];
    for (const id of fetchUnsupported) {
      const provider = getProvider(id)!;
      await expect(provider.fetch('https://example.com', { id, baseUrl: '' })).rejects.toThrow(
        'does not support web_fetch',
      );
    }
  });
});
