import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveProvider, resolveSearchProvider } from '../config.js';
import { search } from '../search.js';
import type { WebToolSettings } from '../types.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const metadata = { search_metadata: { status: 'Success' } };
const goto = (token: string) => `https://www.google.com/goto?url=${token}`;
const reply = {
  ...metadata,
  organic_results: [
    {
      position: 1,
      title: 'Direct',
      link: 'https://docs.example.com/1',
      domain: 'docs.example.com',
      snippet: 'First snippet',
    },
    { position: 2, title: 'Redirect', link: goto('a'), domain: 'blog.example.org' },
    { position: 3, title: 'Unknown redirect', link: goto('b'), snippet: 'No domain' },
    { position: 4, link: 'https://nodomain.example.net/4' },
  ],
};

const settings: WebToolSettings = { search: { provider: 'searchapi' } };

function sentParams(call = 0): URLSearchParams {
  return (mockFetch.mock.calls[call]![0] as URL).searchParams;
}

describe('searchapi search provider', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.SEARCHAPI_API_KEY = 'env-key';
    mockFetch.mockReset();
    mockFetch.mockImplementation(async () => Response.json(reply));
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('sends a GET with a Bearer key and no unset filters', async () => {
    const result = await search({ query: 'pi agent', topic: 'news' }, settings);

    const [url, opts] = mockFetch.mock.calls[0]!;
    expect(String(url)).toBe('https://www.searchapi.io/api/v1/search?engine=google&q=pi+agent');
    expect(opts.method).toBe('GET');
    expect(opts.redirect).toBe('error');
    expect(opts.headers.Authorization).toBe('Bearer env-key');
    expect(opts.body).toBeUndefined();
    expect(result).toEqual({
      provider: 'searchapi',
      query: 'pi agent',
      results: [
        { title: 'Direct', url: 'https://docs.example.com/1', content: 'First snippet' },
        { title: 'Redirect (blog.example.org)', url: goto('a'), content: '' },
        { title: 'Unknown redirect', url: goto('b'), content: 'No domain' },
        {
          title: 'https://nodomain.example.net/4',
          url: 'https://nodomain.example.net/4',
          content: '',
        },
      ],
    });
  });

  it('prefers the settings key and base URL over the environment', async () => {
    await search(
      { query: 'q' },
      {
        ...settings,
        providers: { searchapi: { apiKey: ' settings-key\n', baseUrl: 'https://sa.example/v1/' } },
      },
    );
    const [url, opts] = mockFetch.mock.calls[0]!;
    expect(String(url)).toBe('https://sa.example/v1/search?engine=google&q=q');
    expect(opts.headers.Authorization).toBe('Bearer settings-key');
  });

  it.each([
    ['day', 'last_day'],
    ['week', 'last_week'],
    ['month', 'last_month'],
    ['year', 'last_year'],
  ] as const)('maps timeRange %s to time_period %s', async (timeRange, period) => {
    await search({ query: 'q', timeRange }, settings);
    expect(sentParams().get('time_period')).toBe(period);
  });

  it('adds domain filters to the query and returns the original one', async () => {
    const result = await search(
      {
        query: 'q',
        includeDomains: ['Example.COM.', 'example.org。'],
        excludeDomains: ['blog.example.org', 'spam.example'],
      },
      settings,
    );
    expect(sentParams().get('q')).toBe(
      'q (site:example.com OR site:example.org) -site:blog.example.org -site:spam.example',
    );
    expect(result.query).toBe('q');
    expect(result.results.map((item) => item.title)).toEqual(['Direct']);
  });

  it('checks an include filter against domain and drops redirects without one', async () => {
    const included = await search({ query: 'q', includeDomains: ['example.org'] }, settings);
    expect(included.results).toEqual([
      { title: 'Redirect (blog.example.org)', url: goto('a'), content: '' },
    ]);
    const google = await search({ query: 'q', includeDomains: ['google.com'] }, settings);
    expect(google.results).toEqual([]);
  });

  it('checks an exclude filter against domain and drops redirects without one', async () => {
    const result = await search({ query: 'q', excludeDomains: ['example.org'] }, settings);
    expect(result.results.map((item) => item.url)).toEqual([
      'https://docs.example.com/1',
      'https://nodomain.example.net/4',
    ]);
  });

  it('matches whole domain labels only', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({
        ...metadata,
        organic_results: [{ title: 'Other', link: 'https://nota.com/', domain: 'nota.com' }],
      }),
    );
    await expect(
      search({ query: 'q', includeDomains: ['a.com'] }, settings),
    ).resolves.toMatchObject({ results: [] });
  });

  it.each([
    ['includeDomains', 'a.com/path'],
    ['includeDomains', 'a..com'],
    ['excludeDomains', '-example.org'],
    ['excludeDomains', 'example.org\nsite.com'],
    ['excludeDomains', 'a.com OR b.com'],
    ['includeDomains', ' '],
  ])('rejects an invalid hostname in %s before searching', async (filter, value) => {
    await expect(search({ query: 'q', [filter]: [value] }, settings)).rejects.toMatchObject({
      errorCategory: 'invalid_request',
      message: expect.stringContaining('hostname'),
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 5],
    [0, 1],
    [2.7, 2],
    [Number.NaN, 5],
    [20, 10],
  ])('trims results to maxResults %s', async (maxResults, expected) => {
    mockFetch.mockResolvedValueOnce(
      Response.json({
        ...metadata,
        organic_results: Array.from({ length: 12 }, (_, i) => ({
          title: `Result ${i}`,
          link: `https://example.com/${i}`,
        })),
      }),
    );
    const result = await search(
      { query: 'q', ...(maxResults === undefined ? {} : { maxResults }) },
      settings,
    );
    expect(result.results).toHaveLength(expected);
    expect([...sentParams().keys()]).toEqual(['engine', 'q']);
  });

  it('keeps only http(s) links and does not count the others', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({
        organic_results: [
          null,
          { title: 'Script', link: 'javascript:alert(1)' },
          { title: 'Number', link: 42 },
          { title: 'Malformed', link: 'https://%' },
          { title: 'Kept', link: 'HTTPS://example.com/ok', snippet: 7 },
        ],
      }),
    );
    const result = await search({ query: 'q', maxResults: 1 }, settings);
    expect(result.results).toEqual([{ title: 'Kept', url: 'HTTPS://example.com/ok', content: '' }]);
  });

  it.each([
    ['the no-results message', { error: "Google didn't return any results." }],
    ['metadata without results', metadata],
    ['metadata with an empty list', { ...metadata, organic_results: [] }],
  ])('treats %s as no results', async (_name, body) => {
    mockFetch.mockResolvedValueOnce(Response.json(body));
    await expect(search({ query: 'q' }, settings)).resolves.toEqual({
      provider: 'searchapi',
      query: 'q',
      results: [],
    });
  });

  it('preserves bounded upstream error text without adjoining response fields', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({
        ...reply,
        error: `Search failed\nfor env-key ${'x'.repeat(2000)}`,
        search_parameters: { q: 'private payload' },
      }),
    );
    const error = (await search({ query: 'q' }, settings).catch((caught) => caught)) as Error;
    expect(error.message).toMatch(/^SearchApi search failed: Search failed\nfor env-key x+$/);
    expect(error.message.length).toBeLessThan(600);
    expect(error.message).not.toContain('private payload');
  });

  it.each([
    ['null', 'null'],
    ['top-level array', '[]'],
    ['HTML', '<html>oops</html>'],
    ['neither results nor metadata', '{}'],
    ['an empty list without metadata', '{"organic_results":[]}'],
    ['results that are not a list', '{"search_metadata":{},"organic_results":{}}'],
    [
      'null results with metadata',
      '{"search_metadata":{"status":"Success"},"organic_results":null}',
    ],
    ['unsuccessful metadata', '{"search_metadata":{"status":"Error"}}'],
    [
      'error status with stale links',
      JSON.stringify({
        search_metadata: { status: 'Error' },
        organic_results: [{ link: 'https://stale.example/' }],
      }),
    ],
    [
      'empty result error with stale links',
      JSON.stringify({ ...reply, error: "Google didn't return any results." }),
    ],
    ['empty metadata', '{"search_metadata":{}}'],
    ['no usable row', '{"search_metadata":{},"organic_results":[{"title":"No link"}]}'],
  ])('rejects a success body with %s as an invalid response', async (_name, body) => {
    mockFetch.mockResolvedValueOnce(new Response(body, { status: 200 }));
    const error = await search({ query: 'q' }, settings).catch((caught) => caught);
    expect(error).toMatchObject({ errorCategory: 'invalid_response' });
    expect(error.message).not.toContain('oops');
  });

  it('preserves the original HTTP error message and status', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({ error: 'Invalid API key: env-key', debug: 'private' }, { status: 401 }),
    );
    await expect(search({ query: 'q' }, settings)).rejects.toMatchObject({
      status: 401,
      message: 'SearchApi API error 401: Invalid API key: env-key',
    });
  });

  it('preserves a non-JSON gateway error', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 502 }));
    await expect(search({ query: 'q' }, settings)).rejects.toMatchObject({
      status: 502,
      message: 'SearchApi API error 502: <html>bad gateway</html>',
    });
  });

  it.each([undefined, '  ', 12345])('requires a key (%s)', async (key) => {
    delete process.env.SEARCHAPI_API_KEY;
    await expect(
      search(
        { query: 'q' },
        { ...settings, providers: { searchapi: { apiKey: key as unknown as string } } },
      ),
    ).rejects.toMatchObject({
      errorCategory: 'configuration_error',
      message: expect.stringContaining('SEARCHAPI_API_KEY'),
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    'bad\r\nX-Injected: 1',
    'sécret',
  ])('rejects a malformed key without echoing it', async (key) => {
    process.env.SEARCHAPI_API_KEY = key;
    const error = (await search({ query: 'q' }, settings).catch((caught) => caught)) as Error;
    expect(error).toMatchObject({ errorCategory: 'configuration_error' });
    expect(error.message).toMatch(/printable ASCII/);
    expect(error.message).not.toContain(key);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects when the caller aborts a pending request', async () => {
    mockFetch.mockImplementationOnce(
      (_url: URL, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
        }),
    );
    const caller = new AbortController();
    const pending = search({ query: 'q' }, settings, caller.signal);
    caller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('stays opt-in: a SearchApi key never makes it the automatic search provider', () => {
    process.env = { SEARCHAPI_API_KEY: 'env-key' };
    expect(resolveSearchProvider({})).toHaveProperty('error');
    expect(resolveSearchProvider({ providers: { tavily: { apiKey: 't' } } })).toMatchObject({
      id: 'tavily',
    });
    expect(resolveProvider('searchapi', {})).toMatchObject({
      id: 'searchapi',
      baseUrl: 'https://www.searchapi.io/api/v1',
      apiKey: 'env-key',
    });
  });
});
