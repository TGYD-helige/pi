import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelBridge } from '../bridge-core.js';
import { ChannelRegistry } from '../registry.js';

const { safeFetchMock } = vi.hoisted(() => ({ safeFetchMock: vi.fn() }));

vi.mock('@amaster.ai/pi-shared', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  safeFetch: safeFetchMock,
}));

describe('ChannelRegistry', () => {
  it('does not resume starting listeners from a retired configuration', async () => {
    const registry = new ChannelRegistry();
    const first = { direction: 'incoming' as const, start: vi.fn(async () => {}) };
    const second = { direction: 'incoming' as const, start: vi.fn(async () => {}) };
    registry.register('first', first);
    registry.register('second', second);
    let resume!: () => void;
    first.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resume = resolve;
        }),
    );
    const starting = registry.startListening();
    await registry.stopAll();
    resume();
    await starting;
    expect(second.start).toHaveBeenCalledOnce();
    expect(registry.hasListeners()).toBe(false);
  });

  it('restarts the same instance only after its previous stop finishes', async () => {
    const registry = new ChannelRegistry();
    const calls: string[] = [];
    const adapter = {
      direction: 'incoming' as const,
      async start() {
        calls.push('start');
      },
      async stop() {
        await Promise.resolve();
        calls.push('stop');
      },
    };
    registry.register('bot', adapter);
    registry.unregister('bot');
    expect(await registry.register('bot', adapter)).toBe(true);
    expect(calls).toEqual(['start', 'stop', 'start']);
    await registry.stopAll();
  });

  it('stops every listener even if one fails, and rejects registration during shutdown', async () => {
    const registry = new ChannelRegistry();
    const stop = vi.fn(async () => {});
    registry.register('bad', {
      direction: 'incoming',
      stop: async () => {
        throw Error('cannot stop');
      },
    });
    registry.register('other', { direction: 'incoming', stop });
    const shutdown = registry.stopAll();
    expect(registry.register('late', { direction: 'incoming' })).toBe(false);
    await expect(shutdown).rejects.toThrow('cannot stop');
    expect(stop).toHaveBeenCalledOnce();
    expect(registry.list()).toEqual([]);
  });

  it.each(['replace', 'restart'])('discards late channel replies after %s', async (mode) => {
    const registry = new ChannelRegistry();
    const send = vi.fn(async () => {});
    const old = { direction: 'bidirectional' as const, send };
    registry.register('bot', old);
    let finish!: (value: { ok: boolean; response: string }) => void;
    const bridge = new ChannelBridge(
      { persistSessions: false },
      '.',
      registry,
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    bridge.start();
    await bridge.handleMessage({
      adapter: 'bot',
      sender: 'chat',
      text: 'hello',
      metadata: { id: 'old' },
    });
    await bridge.handleMessage({ adapter: 'bot', sender: 'chat', text: 'queued' });
    expect(bridge.stats()).toMatchObject({ activePrompts: 1, queued: 1 });
    if (mode === 'restart') {
      bridge.stop();
      bridge.start();
    } else {
      await registry.register('bot', { ...old });
    }
    finish({ ok: true, response: 'private reply' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(bridge.stats()).toMatchObject({ activePrompts: 0, queued: 0 });
    expect(send).not.toHaveBeenCalled();
    bridge.stop();
    await registry.stopAll();
  });

  it('returns timeout classification, ambiguous delivery outcome, and upstream cause', async () => {
    const registry = new ChannelRegistry();
    registry.register('fixture', {
      direction: 'outgoing',
      send: async () => {
        throw new DOMException('gateway read timeout', 'TimeoutError');
      },
    } as any);
    const result = await registry.send({ adapter: 'fixture', recipient: 'room', text: 'hello' });
    expect(result).toHaveProperty('errorCategory', 'timeout');
    expect(result.error).toContain('Delivery may have completed');
    expect(result).toHaveProperty('cause', 'gateway read timeout');
  });

  beforeEach(() => {
    vi.unstubAllGlobals();
    safeFetchMock.mockReset();
    safeFetchMock.mockImplementation((input, init) => globalThis.fetch(input, init));
  });

  it('does not forward webhook credentials to a recipient outside configured routes', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    const log = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const registry = new ChannelRegistry();
    registry.setLogger(log);
    await registry.loadConfig(
      {
        adapters: {
          webhook: { type: 'webhook', secret: 'configured-secret' },
        },
        routes: {
          ops: {
            adapter: 'webhook',
            recipient: 'https://allowed.example/hook?token=recipient-secret',
          },
        },
      },
      '/workspace',
    );

    const rejected = await registry.send({
      adapter: 'ops',
      recipient: 'https://attacker.example/collect',
      text: 'hello',
    });
    const allowed = await registry.send({ adapter: 'ops', recipient: '', text: 'hello' });

    expect(rejected).toEqual({
      ok: false,
      error: 'Credentialed webhook destinations must use a configured route.',
    });
    expect(allowed).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://allowed.example/hook?token=recipient-secret',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer configured-secret' }),
      }),
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain('recipient-secret');
  });

  it('rejects a private webhook destination even when the adapter has no credentials', async () => {
    const { safeFetch } =
      await vi.importActual<typeof import('@amaster.ai/pi-shared')>('@amaster.ai/pi-shared');
    safeFetchMock.mockImplementation(safeFetch);
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const registry = new ChannelRegistry();
    await registry.loadConfig(
      {
        adapters: {
          webhook: { type: 'webhook' },
        },
      },
      '/workspace',
    );

    await expect(
      registry.send({
        adapter: 'webhook',
        recipient: 'http://127.0.0.1/private',
        text: 'hello',
      }),
    ).resolves.toEqual({
      ok: false,
      error: expect.stringContaining('Outbound URL must use a public HTTP(S) destination.'),
      errorCategory: 'invalid_request',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bounds webhook sends and propagates caller cancellation', async () => {
    safeFetchMock.mockResolvedValue(new Response('', { status: 200 }));
    const registry = new ChannelRegistry();
    await registry.loadConfig(
      {
        adapters: { webhook: { type: 'webhook' } },
        routes: { ops: { adapter: 'webhook', recipient: 'https://example.test/hook' } },
      },
      '/workspace',
    );
    const controller = new AbortController();

    await registry.send({ adapter: 'ops', recipient: '', text: 'hello' }, controller.signal);

    const init = safeFetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(false);
    controller.abort();
    expect(init.signal?.aborted).toBe(true);
  });

  it('preserves bounded webhook response bodies in cause on HTTP failure', async () => {
    safeFetchMock.mockResolvedValue(
      new Response('upstream webhook rejected payload', { status: 500 }),
    );
    const registry = new ChannelRegistry();
    await registry.loadConfig({ adapters: { webhook: { type: 'webhook' } } }, '/workspace');

    const result = await registry.send({
      adapter: 'webhook',
      recipient: 'https://example.test/hook',
      text: 'hello',
    });

    expect(result).toMatchObject({
      ok: false,
      errorCategory: 'http_error',
      httpStatus: 500,
      cause: 'Webhook request failed with HTTP 500: upstream webhook rejected payload',
    });
  });

  it('logs bounded metadata without message text or raw adapter errors', async () => {
    const log = vi.fn();
    const registry = new ChannelRegistry();
    registry.setLogger(log);
    registry.register('failing', {
      direction: 'outgoing',
      send: async () => {
        throw new Error('remote body contains configured-secret');
      },
    });

    await registry.send({
      adapter: 'failing',
      recipient: 'target',
      text: 'private message',
      source: 'unit',
    });

    const serialized = JSON.stringify(log.mock.calls);
    expect(serialized).not.toContain('private message');
    expect(serialized).not.toContain('configured-secret');
    expect(log).toHaveBeenCalledWith(
      'message_send_failed',
      { adapter: 'failing', source: 'unit', errorCategory: 'request_failed' },
      'ERROR',
    );
  });
});
