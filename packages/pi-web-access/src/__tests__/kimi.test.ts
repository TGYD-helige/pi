import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { search } from '../search.js';
import type { WebToolSettings } from '../types.js';

const request = vi.fn();
const settings: WebToolSettings = {
  search: { provider: 'kimi' },
  providers: { kimi: { apiKey: 'fixture' } },
};

describe('Kimi search', () => {
  beforeEach(() => {
    request.mockReset();
    vi.stubGlobal('fetch', request);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('defaults to Basic even with time and site filters', async () => {
    request.mockResolvedValueOnce(Response.json({ search_results: [] }));
    await expect(
      search({ query: 'pi', timeRange: 'day', includeDomains: ['example.org'] }, settings),
    ).resolves.toEqual({ provider: 'kimi', query: 'pi', results: [] });
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe('https://api.moonshot.cn/v1/tools/search');
    expect(JSON.parse(init.body)).toEqual({
      text_query: 'pi',
      limit: 5,
      timeout_seconds: 60,
      include_content: false,
    });
  });

  it('uses Basic without Pro fields on a custom API root, keeping domain filters local', async () => {
    request.mockResolvedValueOnce(
      Response.json({
        search_results: [
          { title: 'Wrong', url: 'https://example.net/', snippet: 'skip' },
          { title: 'A', url: 'https://example.org/', snippet: 'short', text: '' },
        ],
      }),
    );
    const result = await search(
      { query: 'pi', includeDomains: ['example.org'], maxResults: 1 },
      {
        ...settings,
        timeoutMs: 5500,
        providers: {
          kimi: { apiKey: 'fixture', baseUrl: 'https://custom.test/v1/', searchMode: 'basic' },
        },
      },
    );
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe('https://custom.test/v1/tools/search');
    expect(JSON.parse(init.body)).toEqual({
      text_query: 'pi',
      limit: 1,
      timeout_seconds: 6,
      include_content: false,
    });
    expect(result.results).toEqual([{ title: 'A', url: 'https://example.org/', content: 'short' }]);
  });

  it('rejects an unknown search mode before sending a paid request', async () => {
    await expect(
      search(
        { query: 'pi' },
        {
          ...settings,
          providers: { kimi: { apiKey: 'fixture', searchMode: 'typo' as 'pro' } },
        },
      ),
    ).rejects.toMatchObject({ errorCategory: 'configuration_error' });
    expect(request).not.toHaveBeenCalled();
  });

  it('checks all sites locally when the list exceeds the Pro limit', async () => {
    request.mockResolvedValueOnce(
      Response.json({
        search_results: [
          { url: 'https://other.org/', snippet: 'unrelated', chunks: [] },
          { url: 'https://six.org/', snippet: 'sixth site', chunks: [] },
        ],
      }),
    );
    const result = await search(
      {
        query: 'pi',
        includeDomains: ['a.org', 'b.org', 'c.org', 'd.org', 'e.org', 'six.org'],
      },
      {
        ...settings,
        providers: {
          kimi: { apiKey: 'fixture', searchMode: 'pro', baseUrl: 'https://custom.test/' },
        },
      },
    );
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe('https://custom.test/v1/tools/search_pro');
    expect(JSON.parse(init.body)).not.toHaveProperty('sites');
    expect(result.results.map((item) => item.url)).toEqual(['https://six.org/']);
  });

  it('rejects invalid chunks without retrying another API', async () => {
    request.mockResolvedValueOnce(
      Response.json({
        search_results: [{ url: 'https://example.org/', chunks: [{ text: {}, score: 1 }] }],
      }),
    );
    await expect(
      search(
        { query: 'pi' },
        { ...settings, providers: { kimi: { apiKey: 'fixture', searchMode: 'pro' } } },
      ),
    ).rejects.toMatchObject({ errorCategory: 'invalid_response' });
    expect(request).toHaveBeenCalledOnce();
  });

  it('preserves upstream failures without switching search modes', async () => {
    request.mockResolvedValueOnce(
      Response.json({ error: { message: 'quota reached', code: 'LIMIT' } }, { status: 429 }),
    );
    await expect(search({ query: 'pi' }, settings)).rejects.toMatchObject({
      status: 429,
      upstream: { message: 'quota reached', code: 'LIMIT' },
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it('requests Pro chunks with a UTC window and uses the snippet when chunks are empty', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-03T01:00:00Z'));
    request.mockResolvedValueOnce(
      Response.json({
        search_results: [
          {
            title: 'A',
            url: 'https://example.org/a',
            snippet: 'summary',
            chunks: [
              { text: 'first', score: 1.2 },
              { text: 'second', score: 0.8 },
            ],
          },
          { title: 'B', url: 'https://example.org/b', snippet: 'short', chunks: [] },
        ],
      }),
    );
    const result = await search(
      { query: 'pi', maxResults: 50, includeDomains: ['EXAMPLE.ORG'], timeRange: 'week' },
      {
        ...settings,
        timeoutMs: 120_000,
        providers: { kimi: { apiKey: 'fixture', searchMode: 'pro' } },
      },
    );
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe('https://api.moonshot.cn/v1/tools/search_pro');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer fixture');
    expect(JSON.parse(init.body)).toEqual({
      text_query: 'pi',
      limit: 20,
      timeout_seconds: 60,
      sites: ['example.org'],
      time_window: { start: '2025-12-27', end: '2026-01-03' },
    });
    expect(result.results).toEqual([
      { title: 'A', url: 'https://example.org/a', content: 'first\n\nsecond', score: 1.2 },
      { title: 'B', url: 'https://example.org/b', content: 'short' },
    ]);
  });
});
