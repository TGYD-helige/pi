import { afterEach, describe, expect, it, vi } from 'vitest';
import { providers } from '../providers/index.js';
import { search } from '../search.js';
import type { WebToolSettings } from '../types.js';

describe.each(providers)('$id HTTP contract', (provider) => {
  const { id } = provider;
  function run(signal?: AbortSignal, apiKey = 'fixture-key', timeoutMs = 5000) {
    const config = { apiKey, accountId: 'fixture-account' };
    const settings: WebToolSettings = {
      timeoutMs,
      search: { provider: id },
      providers: { [id]: config },
    };
    return id === 'unsplash'
      ? provider.imageSearch(
          { query: 'test' },
          { ...config, id, timeoutMs, baseUrl: 'https://example.org' },
          signal,
        )
      : search({ query: 'test' }, settings, signal);
  }

  afterEach(() => vi.unstubAllGlobals());

  it.each([
    `Quota exhausted. ${'x'.repeat(5000)}`,
    JSON.stringify({ error: 'Quota exhausted.', details: 'x'.repeat(5000) }),
  ])('keeps HTTP status and bounded upstream diagnostics (case %#)', async (body) => {
    vi.stubGlobal('fetch', async () => new Response(body, { status: 429 }));
    const pending = run();
    await expect(pending).rejects.toMatchObject({
      status: 429,
      message: expect.stringContaining('Quota exhausted.'),
    });
    await expect(pending).rejects.not.toThrow('x'.repeat(4096));
  });

  it.each(['null', 'broken'])('rejects invalid success payloads (%s)', async (text) => {
    vi.stubGlobal('fetch', async () => new Response(text));
    await expect(run()).rejects.toMatchObject({ errorCategory: 'invalid_response' });
  });

  it('limits successful bodies before parsing them', async () => {
    vi.stubGlobal('fetch', async () => new Response(' '.repeat(2 * 1024 * 1024 + 1)));
    await expect(run()).rejects.toThrow(/size ceiling/i);
  });

  it.each([
    'caller',
    'deadline',
  ])('blocks redirects and cancels the pending request via %s', async (source) => {
    const caller = new AbortController();
    const request = vi.fn(
      async (_url: URL | string, init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
        }),
    );
    vi.stubGlobal('fetch', request);
    const pending = run(caller.signal, 'fixture-key', 10);
    if (source === 'caller') {
      caller.abort();
      await expect(pending).rejects.toBe(caller.signal.reason);
    } else {
      await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(caller.signal.aborted).toBe(false);
    }
    expect(request.mock.calls[0]?.[1].redirect).toBe('error');
  });

  it.each([200, 429])('keeps cancellation while reading HTTP %s', async (status) => {
    const caller = new AbortController();
    vi.stubGlobal('fetch', async () => {
      const text = status === 200 ? '{}' : 'quota';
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
    await expect(run(caller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  if (id !== 'parallel') {
    it('rejects invalid API keys before sending any headers', async () => {
      const request = vi.fn();
      vi.stubGlobal('fetch', request);
      await expect(run(undefined, 'invalid\nkey')).rejects.toMatchObject({
        errorCategory: 'configuration_error',
      });
      expect(request).not.toHaveBeenCalled();
    });
  }
});
