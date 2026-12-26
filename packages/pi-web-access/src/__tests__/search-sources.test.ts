import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProvider } from '../providers/index.js';
import { XaiProvider } from '../providers/xai.js';
import { search } from '../search.js';
import type { BuiltInProviderId, WebToolSettings } from '../types.js';

function links(urls: string[]) {
  return urls.map((url) => ({
    url,
    title: 'Source',
    snippet: 'Snippet',
    description: 'Description',
  }));
}

function citations(urls: string[]) {
  return links(urls).map((row) => ({ ...row, type: 'url_citation' }));
}

function choices(urls: string[]) {
  return { choices: [{ message: { content: 'Answer', annotations: citations(urls) } }] };
}

function responses(urls: string[]) {
  return {
    output: [
      {
        type: 'message',
        content: [{ type: 'output_text', text: 'Answer', annotations: citations(urls) }],
      },
    ],
  };
}

// Parallel uses a multi-message MCP exchange.
type SingleSearch = Exclude<BuiltInProviderId, 'parallel' | 'unsplash'>;
const fixtures: Record<SingleSearch, (urls: string[]) => unknown> = {
  kimi: (urls) => ({ search_results: links(urls) }),
  keenable: (urls) => ({ results: links(urls) }),
  tinyfish: (urls) => ({ results: links(urls) }),
  searchapi: (urls) => ({
    search_metadata: { status: 'Success' },
    organic_results: urls.map((link) => ({ link, domain: 'example.org' })),
  }),
  tavily: (urls) => ({
    query: 'pi',
    answer: 'Answer',
    results: links(urls).map((row) => ({ ...row, content: 'Text', score: 0.85 })),
  }),
  brave: (urls) => ({ web: { results: links(urls) } }),
  firecrawl: (urls) => ({ success: true, data: { web: links(urls) } }),
  you: (urls) => ({ results: { web: links(urls) } }),
  zai: (urls) => ({
    search_result: urls.map((link) => ({ link, title: 'Title', content: 'Text' })),
  }),
  deepseek: (urls) => ({
    results: links(urls).map((row) => ({ ...row, summary: 'Summary', rerank_score: 1.5 })),
  }),
  cloudflare: (urls) => ({ items: links(urls) }),
  gemini: (urls) => ({
    candidates: [
      {
        content: { parts: [{ text: 'Answer' }] },
        groundingMetadata: {
          groundingChunks: urls.map((uri) => ({ web: { title: 'Title', uri } })),
        },
      },
    ],
  }),
  anthropic: (urls) => ({
    content: [{ type: 'text', text: 'Answer', citations: citations(urls) }],
  }),
  perplexity: (urls) => ({ output: [{ type: 'search_results', results: links(urls) }] }),
  openai: responses,
  dashscope: responses,
  openrouter: choices,
  mimo: choices,
  xai: (urls) => ({ output: [], citations: links(urls) }),
};

describe.each(Object.keys(fixtures) as SingleSearch[])('%s search sources', (provider) => {
  const settings: WebToolSettings = {
    search: { provider },
    providers: { [provider]: { apiKey: 'fixture-key', accountId: 'fixture-account' } },
  };
  afterEach(() => vi.unstubAllGlobals());

  it('selects usable links by direct host before limiting and keeps provider fields', async () => {
    const urls = [
      'https://[2001:db8::1]/',
      'https://notexample.org/',
      'https://blog.example.org/news',
      'https://%',
      'https://docs.example.org/1',
      'https://docs.example.org/2',
    ];
    vi.stubGlobal('fetch', async () => Response.json(fixtures[provider](urls)));
    const result = await search(
      {
        query: 'pi',
        includeDomains: ['EXAMPLE.org。'],
        excludeDomains: ['Blog.Example.org.'],
        maxResults: 1,
      },
      settings,
    );
    expect(result.results.map((item) => item.url)).toEqual(['https://docs.example.org/1']);
    if (provider === 'deepseek')
      expect(result.results[0]).toMatchObject({ content: 'Summary', score: 1.5 });
    if (provider === 'tavily')
      expect(result).toMatchObject({
        answer: 'Answer',
        results: [{ content: 'Text', score: 0.85 }],
      });
  });

  it('matches underscore subdomains by the parsed URL host', async () => {
    const url = 'https://foo_bar.example.org./page';
    vi.stubGlobal('fetch', async () => Response.json(fixtures[provider]([url])));
    const included = await search({ query: 'pi', includeDomains: ['example.org'] }, settings);
    expect(included.results.map((item) => item.url)).toEqual([url]);
    const unrelated = await search({ query: 'pi', excludeDomains: ['other.org'] }, settings);
    expect(unrelated.results.map((item) => item.url)).toEqual([url]);
    const excluded = await search({ query: 'pi', excludeDomains: ['example.org'] }, settings);
    expect(excluded.results).toEqual([]);
  });

  it('keeps direct IPv6 links when excluding an unrelated domain', async () => {
    const url = 'https://[2001:db8::1]/';
    vi.stubGlobal('fetch', async () => Response.json(fixtures[provider]([url])));
    const result = await search({ query: 'pi', excludeDomains: ['example.org'] }, settings);
    expect(result.results.map((item) => item.url)).toEqual([url]);
  });

  it('does not spend the result limit on a URL too large to return', async () => {
    const urls = [`https://example.org/${'x'.repeat(17000)}`, 'https://example.org/usable'];
    vi.stubGlobal('fetch', async () => Response.json(fixtures[provider](urls)));
    const response = await search({ query: 'pi', maxResults: 1 }, settings);
    expect(response.results[0]?.url.endsWith('/usable')).toBe(true);
  });

  it('rejects a page with only malformed links', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json(fixtures[provider](['https://%', 'https:broken'])),
    );
    await expect(search({ query: 'pi' }, settings)).rejects.toMatchObject({
      errorCategory: 'invalid_response',
    });
  });

  it('rejects invalid domains before the request', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    await expect(
      search({ query: 'pi', includeDomains: ['https://example.org/path'] }, settings),
    ).rejects.toThrow(/hostname/);
    expect(request).not.toHaveBeenCalled();
  });

  it('accepts a page whose usable sources were all excluded', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json(fixtures[provider](['https://sub.example.org/'])),
    );
    await expect(
      search({ query: 'pi', excludeDomains: ['example.org'] }, settings),
    ).resolves.toMatchObject({ provider, query: 'pi', results: [] });
  });
});

describe('provider-specific search operations', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(
    (Object.keys(fixtures) as SingleSearch[]).filter((id) => id !== 'cloudflare'),
  )('rejects missing or malformed result collections for %s', async (provider) => {
    for (const payload of [{}, { results: 'bad' }]) {
      vi.stubGlobal('fetch', async () => Response.json(payload));
      await expect(
        search(
          { query: 'pi' },
          { search: { provider }, providers: { [provider]: { apiKey: 'fixture' } } },
        ),
      ).rejects.toMatchObject({ errorCategory: 'invalid_response' });
    }
  });

  it.each([
    'dashscope',
    'unsplash',
    'deepseek',
    'xai',
  ] as const)('discards invalid %s links before limiting', async (id) => {
    const source = links([
      'javascript:bad',
      `https://example.org/${'x'.repeat(17000)}`,
      ...Array.from({ length: 23 }, (_, i) => `https://example.org/${i}`),
    ]);
    const payload = {
      dashscope: { output: [{ type: 'web_search_image_call', output: JSON.stringify(source) }] },
      deepseek: {
        type: 'text_to_image',
        results: source.map(({ url }) => ({
          title: 'Image',
          url: 'https://example.org/',
          image: { url },
        })),
      },
      unsplash: { results: source.map(({ url }) => ({ urls: { regular: url } })) },
      xai: { output: [], citations: source },
    };
    vi.stubGlobal('fetch', async () => Response.json(payload[id]));
    const config = { id, baseUrl: 'https://example.org', apiKey: 'fixture' };
    const response =
      id === 'xai'
        ? await new XaiProvider().xsearch({ query: 'pi' }, config)
        : await getProvider(id)!.imageSearch({ query: 'pi' }, config);
    expect(response.results.map((item) => item.url)).toEqual(
      source.slice(2, id === 'unsplash' ? 12 : 22).map((item) => item.url),
    );
  });

  it.each([
    ['mimo', choices([''])],
    ['anthropic', fixtures.anthropic([''])],
    ['openai', responses([''])],
    [
      'openai',
      { output: [{ type: 'message', content: [{ type: 'output_text', annotations: [null] }] }] },
    ],
    [
      'gemini',
      { candidates: [{ content: { parts: [] }, groundingMetadata: { groundingChunks: [null] } }] },
    ],
    ['anthropic', { content: [{ type: 'text', text: 'pi', citations: [null] }] }],
    ['perplexity', { output: [{ type: 'search_results', results: [null] }] }],
    ['cloudflare', { items: [{ title: 'Pi', url: 'https://pi.dev/\ninvalid' }] }],
  ] as const)('rejects malformed nested sources for %s', async (provider, body) => {
    vi.stubGlobal('fetch', async () => Response.json(body));
    await expect(
      search(
        { query: 'pi' },
        {
          search: { provider },
          providers: { [provider]: { apiKey: 'fixture', accountId: 'fixture' } },
        },
      ),
    ).rejects.toMatchObject({ errorCategory: 'invalid_response' });
  });

  it('matches a Gemini grounding redirect by its reported hostname only', async () => {
    const uri = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc';
    const chunks = [{ web: { uri, title: 'docs.example.org' } }];
    vi.stubGlobal('fetch', async () =>
      Response.json({
        candidates: [{ content: { parts: [] }, groundingMetadata: { groundingChunks: chunks } }],
      }),
    );
    const settings = {
      search: { provider: 'gemini' as const },
      providers: { gemini: { apiKey: 'fixture' } },
    };
    const included = await search({ query: 'pi', includeDomains: ['example.org'] }, settings);
    expect(included.results.map((item) => item.url)).toEqual([uri]);
    const excluded = await search({ query: 'pi', excludeDomains: ['example.org'] }, settings);
    expect(excluded.results).toEqual([]);
  });

  it('does not narrow a Z.AI search to just the first of multiple allowed domains', async () => {
    const request = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json(fixtures.zai(['https://a.test', 'https://b.test'])),
    );
    vi.stubGlobal('fetch', request);
    const result = await search(
      { query: 'pi', includeDomains: ['a.test', 'b.test'], excludeDomains: ['a.test'] },
      { search: { provider: 'zai' }, providers: { zai: { apiKey: 'fixture' } } },
    );
    expect(JSON.parse(String(request.mock.calls[0]![1].body)).search_domain_filter).toBeUndefined();
    expect(result.results.map((r) => r.url)).toEqual(['https://b.test']);
  });

  it('uses one upstream Anthropic domain filter and checks both locally', async () => {
    const request = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json(fixtures.anthropic(['https://blog.example.org', 'https://example.org'])),
    );
    vi.stubGlobal('fetch', request);
    const result = await search(
      { query: 'pi', includeDomains: ['example.org'], excludeDomains: ['blog.example.org'] },
      { search: { provider: 'anthropic' }, providers: { anthropic: { apiKey: 'fixture' } } },
    );
    const tool = JSON.parse(String(request.mock.calls[0]![1].body)).tools[0];
    expect(tool.allowed_domains).toEqual(['example.org']);
    expect(tool.blocked_domains).toBeUndefined();
    expect(result.results.map((r) => r.url)).toEqual(['https://example.org']);
  });

  it.each([
    ['xai', responses(['https://docs.example.org'])],
    ['xai', { output: [], citations: ['https://docs.example.org'] }],
    [
      'openrouter',
      {
        choices: [
          {
            message: {
              content: 'answer',
              annotations: [
                {
                  type: 'web_search_citation',
                  web_search_citation: { cited_text: 'Source', url: 'https://docs.example.org' },
                },
              ],
            },
          },
        ],
      },
    ],
    [
      'openrouter',
      {
        choices: [
          {
            message: {
              content: 'answer',
              annotations: [
                {
                  type: 'url_citation',
                  url_citation: { title: 'Source', url: 'https://docs.example.org' },
                },
              ],
            },
          },
        ],
      },
    ],
  ] as const)('keeps %s provider citations and applies hostname filters', async (provider, body) => {
    vi.stubGlobal('fetch', async () => Response.json(body));
    const result = await search(
      { query: 'pi', includeDomains: ['example.org'] },
      { search: { provider }, providers: { [provider]: { apiKey: 'fixture' } } },
    );
    expect(result.results.map((r) => r.url)).toEqual(['https://docs.example.org']);
  });

  it.each([
    'empty',
    'accepted',
    'wrong id',
  ])('handles Parallel MCP sessions with %s replies', async (mode) => {
    const methods: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      expect(headers.has('authorization')).toBe(false);
      if (methods.length) expect(headers.get('Mcp-Session-Id')).toBe('session');
      if (init.method === 'DELETE') {
        methods.push('DELETE');
        return new Response(null, { status: 204 });
      }
      const { method, id } = JSON.parse(String(init.body));
      methods.push(method);
      if (method === 'initialize')
        return Response.json({ id, result: {} }, { headers: { 'Mcp-Session-Id': 'session' } });
      if (method === 'notifications/initialized')
        return new Response(mode === 'accepted' ? 'Accepted' : null, { status: 202 });
      if (method === 'tools/list')
        return Response.json({ id, result: { tools: [{ name: 'web_search' }] } });
      const results = [
        { url: 'https://example.org/' },
        { url: 'https://pi.dev/', excerpts: ['Pi'] },
      ];
      const event = JSON.stringify({
        id: mode === 'wrong id' ? id + 1 : id,
        result: { structuredContent: { results } },
      });
      return new Response(`data: ${event}\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    const pending = search(
      { query: 'pi', maxResults: 1, excludeDomains: ['example.org'] },
      {
        search: { provider: 'parallel' },
        providers: { parallel: { headers: { Authorization: 'skip' } } },
      },
    );
    if (mode === 'wrong id')
      await expect(pending).rejects.toMatchObject({ errorCategory: 'invalid_response' });
    else expect((await pending).results).toMatchObject([{ url: 'https://pi.dev/', content: 'Pi' }]);
    expect(methods).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/call',
      'DELETE',
    ]);
  });
});
