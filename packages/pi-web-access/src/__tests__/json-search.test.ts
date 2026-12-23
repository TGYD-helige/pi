import { afterEach, describe, expect, it, vi } from 'vitest';
import { search } from '../search.js';
import type { WebToolSettings } from '../types.js';

function directReply(urls: string[]) {
  return { results: urls.map((url) => ({ url })) };
}

const fixtures = [
  { provider: 'keenable', reply: directReply },
  { provider: 'tinyfish', reply: directReply },
  {
    provider: 'searchapi',
    reply: (urls: string[]) => ({
      search_metadata: { status: 'Success' },
      organic_results: urls.map((link) => ({ link, domain: 'example.org' })),
    }),
  },
] as const;

describe.each(fixtures)('$provider JSON search', ({ provider, reply }) => {
  const settings: WebToolSettings = {
    search: { provider },
    providers: { [provider]: { apiKey: 'fixture-key' } },
  };

  afterEach(() => vi.unstubAllGlobals());

  it('checks direct hosts and usable URLs before applying the result limit', async () => {
    const body = reply([
      'https://notexample.org/',
      'https://blog.example.org/news',
      'https://%',
      'https://docs.example.org/1',
      'https://docs.example.org/2',
    ]);
    vi.stubGlobal('fetch', async () => Response.json(body));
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
  });

  it.each([
    'Daily quota exhausted.',
    JSON.stringify({ error: 'Daily quota exhausted.', details: 'x'.repeat(5000) }),
  ])('retains HTTP status and a bounded upstream cause (case %#)', async (text) => {
    vi.stubGlobal('fetch', async () => new Response(text, { status: 429 }));
    const pending = search({ query: 'pi' }, settings);
    await expect(pending).rejects.toMatchObject({
      status: 429,
      message: expect.stringContaining('Daily quota exhausted.'),
    });
    await expect(pending).rejects.not.toThrow('x'.repeat(4096));
  });

  it.each([
    {},
    { results: {} },
    reply(['https://%', 'https:broken']),
  ])('rejects a broken response instead of reporting no matches (case %#)', async (body) => {
    vi.stubGlobal('fetch', async () => Response.json(body));
    await expect(search({ query: 'pi' }, settings)).rejects.toMatchObject({
      errorCategory: 'invalid_response',
    });
  });

  it('returns an empty page when all usable results are excluded', async () => {
    vi.stubGlobal('fetch', async () => Response.json(reply(['https://sub.example.org/'])));
    const result = await search({ query: 'pi', excludeDomains: ['example.org'] }, settings);
    expect(result).toEqual({ provider, query: 'pi', results: [] });
  });

  it('rejects an oversized body even without a content-length header', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ ...reply([]), padding: 'x'.repeat(2 * 1024 * 1024) }),
    );
    await expect(search({ query: 'pi' }, settings)).rejects.toThrow(/size ceiling/i);
  });

  it('rejects malformed credentials before making a request', async () => {
    const fetch = vi.fn(async () => Response.json(reply([])));
    vi.stubGlobal('fetch', fetch);
    await expect(
      search(
        { query: 'pi' },
        {
          ...settings,
          providers: { [provider]: { apiKey: 'bad\r\nkey' } },
        },
      ),
    ).rejects.toMatchObject({ errorCategory: 'configuration_error' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses HTTP redirects and forwards caller cancellation', async () => {
    const caller = new AbortController();
    const fetch = vi.fn(async (_url: URL | string, init: RequestInit) => {
      expect(init.redirect).toBe('error');
      return new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
    });
    vi.stubGlobal('fetch', fetch);
    const pending = search({ query: 'pi' }, settings, caller.signal);
    caller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([200, 429])('keeps cancellation while reading HTTP %s', async (status) => {
    const caller = new AbortController();
    vi.stubGlobal('fetch', async () => {
      const text = status === 200 ? JSON.stringify(reply([])) : 'quota';
      const body = new ReadableStream(
        {
          pull(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
            caller.abort();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status });
    });
    await expect(search({ query: 'pi' }, settings, caller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
