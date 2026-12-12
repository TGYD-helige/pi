import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveProvider, resolveSearchProvider } from '../config.js';
import { search } from '../search.js';
import type { WebToolSettings } from '../types.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const reply = {
  query: 'pi agent',
  mode: 'pro',
  results: [
    { title: 'One', url: 'https://example.com/1', snippet: 'First snippet', description: '' },
    { title: null, url: 'https://example.com/2', snippet: null },
  ],
};

describe('keenable search provider', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    delete process.env.KEENABLE_API_KEY;
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({ ok: true, json: async () => reply });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('uses the keyless public endpoint with an app title and no credentials', async () => {
    const settings: WebToolSettings = { search: { provider: 'keenable' } };
    const result = await search({ query: 'pi agent' }, settings);

    const [url, opts] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://api.keenable.ai/v1/search/public');
    expect(opts.method).toBe('POST');
    expect(opts.headers['X-Keenable-Title']).toBe('pi-web-access');
    expect(opts.headers['X-API-Key']).toBeUndefined();
    expect(opts.headers.Authorization).toBeUndefined();
    expect(JSON.parse(opts.body)).toEqual({
      query: 'pi agent',
      max_results: 5,
      disable_cards: true,
    });
    expect(result.provider).toBe('keenable');
    expect(result.results).toEqual([
      { title: 'One', url: 'https://example.com/1', content: 'First snippet' },
      { title: 'https://example.com/2', url: 'https://example.com/2', content: '' },
    ]);
  });

  it('uses /v1/search with X-API-Key when a key is configured', async () => {
    process.env.KEENABLE_API_KEY = 'env-key';
    await search({ query: 'q' }, { search: { provider: 'keenable' } });
    let [url, opts] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://api.keenable.ai/v1/search');
    expect(opts.headers['X-API-Key']).toBe('env-key');
    expect(opts.headers['X-Keenable-Title']).toBeUndefined();

    await search(
      { query: 'q' },
      {
        search: { provider: 'keenable' },
        providers: { keenable: { apiKey: 'settings-key', baseUrl: 'https://kn.example/' } },
      },
    );
    [url, opts] = mockFetch.mock.calls[1]!;
    expect(url).toBe('https://kn.example/v1/search');
    expect(opts.headers['X-API-Key']).toBe('settings-key');
  });

  it('maps timeRange, domains and clamps max results', async () => {
    await search(
      {
        query: 'q',
        maxResults: 500,
        timeRange: 'week',
        includeDomains: ['arxiv.org'],
        excludeDomains: ['spam.example'],
      },
      { search: { provider: 'keenable' } },
    );
    expect(JSON.parse(mockFetch.mock.calls[0]![1].body)).toMatchObject({
      max_results: 50,
      published_after: '7d',
      site: 'arxiv.org',
      exclude_domains: ['spam.example'],
    });

    await search(
      { query: 'q', includeDomains: ['a.com', 'b.com'] },
      { search: { provider: 'keenable' } },
    );
    expect(JSON.parse(mockFetch.mock.calls[1]![1].body).site).toBeUndefined();
  });

  it('reports HTTP errors with the status', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      body: null,
      text: async () => 'rate limited',
    });
    await expect(
      search({ query: 'q' }, { search: { provider: 'keenable' } }),
    ).rejects.toMatchObject({
      status: 429,
      message: expect.stringContaining('429'),
    });
  });

  it('stays opt-in: a Keenable key never makes it the automatic search provider', () => {
    process.env.KEENABLE_API_KEY = 'env-key';
    expect(resolveSearchProvider({})).toHaveProperty('error');
    expect(resolveSearchProvider({ providers: { tavily: { apiKey: 't' } } })).toMatchObject({
      id: 'tavily',
    });
    expect(resolveProvider('keenable', {})).toMatchObject({
      id: 'keenable',
      baseUrl: 'https://api.keenable.ai',
      apiKey: 'env-key',
    });
  });
});
