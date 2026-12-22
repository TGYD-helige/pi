import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveProvider, resolveSearchProvider } from '../config.js';
import { search } from '../search.js';
import type { WebToolSettings } from '../types.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const reply = {
  query: 'pi agent',
  page: 0,
  results: [
    {
      position: 1,
      site_name: 'example.com',
      title: 'One',
      url: 'https://example.com/1',
      snippet: 'First snippet',
    },
    { position: 2, site_name: 'example.com', title: '', url: 'https://example.com/2' },
    { position: 3, site_name: 'example.com', title: 'Three', url: 'https://example.com/3' },
  ],
};

const settings: WebToolSettings = { search: { provider: 'tinyfish' } };

function sentUrl(call = 0): URL {
  return mockFetch.mock.calls[call]![0] as URL;
}

describe('tinyfish search provider', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.TINYFISH_API_KEY = 'env-key';
    mockFetch.mockReset();
    mockFetch.mockImplementation(async () => Response.json(reply));
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('sends a GET with the key, client name and no unset filters', async () => {
    const result = await search({ query: 'pi agent' }, settings);

    const [url, opts] = mockFetch.mock.calls[0]!;
    expect(String(url)).toBe('https://api.search.tinyfish.ai/?query=pi+agent');
    expect(opts.method).toBe('GET');
    expect(opts.redirect).toBe('error');
    expect(opts.headers['X-API-Key']).toBe('env-key');
    expect(opts.headers['X-TF-Client-Name']).toBe('pi-web-access');
    expect(opts.body).toBeUndefined();
    expect(result).toEqual({
      provider: 'tinyfish',
      query: 'pi agent',
      results: [
        { title: 'One', url: 'https://example.com/1', content: 'First snippet' },
        { title: 'https://example.com/2', url: 'https://example.com/2', content: '' },
        { title: 'Three', url: 'https://example.com/3', content: '' },
      ],
    });
  });

  it('prefers the settings key and base URL over the environment', async () => {
    await search(
      { query: 'q' },
      {
        ...settings,
        providers: { tinyfish: { apiKey: 'settings-key', baseUrl: 'https://ts.example/' } },
      },
    );
    const [url, opts] = mockFetch.mock.calls[0]!;
    expect(String(url)).toBe('https://ts.example/?query=q');
    expect(opts.headers['X-API-Key']).toBe('settings-key');
  });

  it('maps timeRange, news and domain filters', async () => {
    await search(
      {
        query: 'q',
        topic: 'news',
        timeRange: 'week',
        includeDomains: ['arxiv.org', 'Example.COM.'],
        excludeDomains: ['spam.example'],
      },
      settings,
    );
    const params = sentUrl().searchParams;
    expect(params.get('recency_minutes')).toBe('10080');
    expect(params.get('domain_type')).toBe('news');
    expect(params.get('include_domains')).toBe('arxiv.org,example.com');
    expect(params.get('exclude_domains')).toBe('spam.example');
  });

  it.each([
    ['day', '1440'],
    ['month', '43200'],
    ['year', '525600'],
  ] as const)('maps timeRange %s to %s minutes', async (timeRange, minutes) => {
    await search({ query: 'q', timeRange }, settings);
    expect(sentUrl().searchParams.get('recency_minutes')).toBe(minutes);
  });

  it.each([
    [1, 1],
    [2.7, 2],
    [Number.NaN, 3],
    [20, 3],
  ])('trims results to maxResults %s', async (maxResults, expected) => {
    const result = await search({ query: 'q', maxResults }, settings);
    expect(result.results).toHaveLength(expected);
    expect(sentUrl().searchParams.has('page')).toBe(false);
  });

  it('treats null results as no results', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ query: 'q', page: 0, results: null }));
    await expect(search({ query: 'q' }, settings)).resolves.toMatchObject({ results: [] });
  });

  it.each([
    ['a query over 2000 characters', { query: 'x'.repeat(2001) }, /2000 characters/],
    ['a domain with a path', { query: 'q', includeDomains: ['a.com/path'] }, /hostname/],
    ['a domain with search syntax', { query: 'q', excludeDomains: ['a.com OR b.com'] }, /hostname/],
    [
      'domain filters over 1000 characters',
      { query: 'q', includeDomains: Array.from({ length: 80 }, (_, i) => `site${i}.example`) },
      /1000 characters/,
    ],
  ])('rejects %s before searching', async (_name, params, message) => {
    await expect(search(params, settings)).rejects.toThrow(message);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('requires a key', async () => {
    delete process.env.TINYFISH_API_KEY;
    await expect(search({ query: 'q' }, settings)).rejects.toThrow(/TINYFISH_API_KEY/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    'bad\r\nX-Injected: 1',
    'sécret',
  ])('rejects a malformed key without echoing it', async (key) => {
    process.env.TINYFISH_API_KEY = key;
    const error = await search({ query: 'q' }, settings).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(key);
    expect((error as Error).message).toMatch(/printable ASCII/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([401, 402, 403, 429])('reports HTTP %s with the status', async (status) => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'upstream says no' }), { status }),
    );
    await expect(search({ query: 'q' }, settings)).rejects.toMatchObject({
      status,
      message: expect.stringContaining(`TinySearch API error ${status}`),
    });
  });

  it('keeps only http(s) result URLs', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({
        results: [
          { title: 'Script', url: 'javascript:alert(1)' },
          { title: 'Number', url: 42 },
          { url: 'https://' },
          { url: 'https://%' },
          { title: 'Kept', url: 'HTTPS://example.com/ok', snippet: 7 },
        ],
      }),
    );
    const result = await search({ query: 'q', maxResults: 1 }, settings);
    expect(result.results).toEqual([{ title: 'Kept', url: 'HTTPS://example.com/ok', content: '' }]);
  });

  it('rejects results that are not an array', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ results: { url: 'https://a.com' } }));
    await expect(search({ query: 'q' }, settings)).rejects.toThrow(/unexpected shape/);
  });

  it('trims surrounding whitespace from the key', async () => {
    process.env.TINYFISH_API_KEY = 'env-key\n';
    await search({ query: 'q' }, settings);
    expect(mockFetch.mock.calls[0]![1].headers['X-API-Key']).toBe('env-key');
  });

  it('counts the query limit the way JavaScript strings do', async () => {
    await expect(search({ query: '\u{1F41F}'.repeat(1001) }, settings)).rejects.toThrow(
      /2000 characters/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('treats a key that is not a string as missing', async () => {
    const error = await search(
      { query: 'q' },
      { ...settings, providers: { tinyfish: { apiKey: 12345 as unknown as string } } },
    ).catch((caught: Error) => caught);
    expect((error as Error).message).toMatch(/not configured/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['null', 'null'],
    ['top-level array', '[]'],
    ['missing results', '{}'],
    ['error object', '{"error":"unavailable"}'],
    ['HTML', '<html>oops</html>'],
  ])('rejects a %s success body as an invalid response', async (_name, body) => {
    mockFetch.mockResolvedValueOnce(new Response(body, { status: 200 }));
    await expect(search({ query: 'q' }, settings)).rejects.toMatchObject({
      errorCategory: 'invalid_response',
    });
  });

  it('rejects oversized success bodies', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({ results: [], padding: 'x'.repeat(2 * 1024 * 1024) }),
    );
    await expect(search({ query: 'q' }, settings)).rejects.toThrow(/size ceiling/i);
  });

  it('stays opt-in: a TinyFish key never makes it the automatic search provider', () => {
    process.env = { TINYFISH_API_KEY: 'env-key' };
    expect(resolveSearchProvider({})).toHaveProperty('error');
    expect(resolveSearchProvider({ providers: { tavily: { apiKey: 't' } } })).toMatchObject({
      id: 'tavily',
    });
    expect(resolveProvider('tinyfish', {})).toMatchObject({
      id: 'tinyfish',
      baseUrl: 'https://api.search.tinyfish.ai',
      apiKey: 'env-key',
    });
  });
});
