import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelBridge } from '../bridge.js';
import { ChannelRegistry } from '../registry.js';
import type { OnIncomingMessage } from '../types.js';

const { safeFetchMock } = vi.hoisted(() => ({ safeFetchMock: vi.fn() }));

vi.mock('@amaster.ai/pi-shared', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  safeFetch: safeFetchMock,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('ChannelRegistry', () => {
  it('discards only temporary Feishu images from a retired listener', async () => {
    const registry = new ChannelRegistry();
    const receive = vi.fn();
    registry.setOnIncoming(receive);
    const start = vi.fn(async (_onMessage: OnIncomingMessage) => {});
    const adapter = { direction: 'incoming' as const, start };
    await registry.register('chat', adapter);
    const [retired] = start.mock.calls[0]!;
    await registry.register('chat', { ...adapter });
    const [current] = start.mock.calls[1]!;
    const dir = mkdtempSync(join(tmpdir(), 'pi-channels-feishu-image-'));
    const other = mkdtempSync(join(tmpdir(), 'pi-channels-other-'));
    try {
      const attachments = [dir, other].map((directory) => {
        const path = join(directory, 'image');
        writeFileSync(path, 'fixture');
        return { type: 'image' as const, path };
      });
      const message = { adapter: 'feishu', sender: 'sender', text: '', attachments };
      await retired(message);
      expect(receive).not.toHaveBeenCalled();
      expect(existsSync(dir)).toBe(false);
      expect(existsSync(join(other, 'image'))).toBe(true);
      await current({ ...message, text: 'active', attachments: [] });
      expect(receive).toHaveBeenCalledWith(expect.objectContaining({ text: 'active' }));
    } finally {
      await registry.stopAll();
      for (const directory of [dir, other]) rmSync(directory, { recursive: true, force: true });
    }
  });

  it('guards shutdown before calling a runtime stop handler', async () => {
    const registry = new ChannelRegistry();
    const start = vi.fn(async () => {});
    let installed: boolean | undefined;
    registry.register('old', {
      direction: 'outgoing',
      stop: async () => {
        installed = await registry.register('new', { direction: 'incoming', start });
      },
    });
    await registry.stopAll();
    expect(installed).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(registry.hasListeners()).toBe(false);
  });

  it('cancels an opening connection when stopping the listener', async () => {
    const registry = new ChannelRegistry();
    const connected = deferred<void>();
    registry.register('bot', {
      direction: 'incoming',
      start: () => connected.promise,
      stop: async () => connected.resolve(),
    });
    await registry.stopAll();
    expect(registry.hasListeners()).toBe(false);
  }, 1000);

  it('keeps the webhook policy with the winning adapter during replacement', async () => {
    const registry = new ChannelRegistry();
    const gate = deferred<void>();
    registry.register('hook', { direction: 'outgoing', stop: () => gate.promise });
    const first = registry.loadAdapter('hook', { type: 'webhook', secret: 'fixture' }, '.');
    const second = registry.loadAdapter('hook', { type: 'webhook' }, '.');
    gate.resolve();
    await Promise.all([first, second]);
    const result = await registry.send({
      adapter: 'hook',
      recipient: 'https://example.test',
      text: 'hi',
    });
    expect(result.error).toContain('configured route');
  });

  it('bounds shutdown while reserving the name until a late start is cleaned up', async () => {
    vi.useFakeTimers();
    try {
      const registry = new ChannelRegistry();
      const ready = deferred<void>();
      const stop = vi.fn(async () => {});
      registry.register('bot', { direction: 'incoming', start: () => ready.promise, stop });
      const closing = expect(registry.stopAll()).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(10000);
      await closing;
      const start = vi.fn(async () => {});
      const next = registry.register('bot', { direction: 'incoming', start });
      expect(start).not.toHaveBeenCalled();
      ready.resolve();
      expect(await next).toBe(true);
      expect(stop).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledOnce();
      await registry.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retires an adapter by name before a different instance starts', async () => {
    const registry = new ChannelRegistry();
    const closing = deferred<void>();
    const start = vi.fn(async () => {});
    registry.register('bot', { direction: 'incoming', stop: () => closing.promise });
    registry.unregister('bot');
    const replacing = registry.register('bot', { direction: 'incoming', start });
    expect(start).not.toHaveBeenCalled();
    closing.resolve();
    expect(await replacing).toBe(true);
    expect(start).toHaveBeenCalledOnce();
    await registry.stopAll();
  });

  it('stops a listener after its pending start, and retries failed cleanup', async () => {
    const registry = new ChannelRegistry();
    const ready = deferred<void>();
    let connected = false;
    const stop = vi.fn(async () => {
      connected = false;
    });
    registry.register('bot', {
      direction: 'incoming',
      async start() {
        await ready.promise;
        connected = true;
      },
      stop,
    });
    const closing = registry.stopAll();
    await new Promise((resolve) => setImmediate(resolve));
    ready.resolve();
    await closing;
    expect(connected).toBe(false);
    stop.mockClear();
    stop.mockRejectedValueOnce(Error('busy'));
    registry.register('bot', { direction: 'incoming', stop });
    await expect(registry.stopAll()).rejects.toThrow('busy');
    await registry.stopAll();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it('keeps sender work serialized across a bridge restart', async () => {
    const registry = new ChannelRegistry();
    const first = deferred<{ ok: boolean; response: string }>();
    const run = vi.fn(() => first.promise);
    const bridge = new ChannelBridge({ persistSessions: false }, '.', registry, run);
    const message = { adapter: 'bot', sender: 'chat', text: 'hello' };
    bridge.start();
    await bridge.handleMessage(message);
    bridge.stop();
    bridge.start();
    await bridge.handleMessage(message);
    expect(run).toHaveBeenCalledOnce();
    first.resolve({ ok: true, response: 'done' });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    bridge.stop();
  });

  it('delivers replies directly and commits history only on successful delivery', async () => {
    const registry = new ChannelRegistry();
    const send = vi.fn(async () => {});
    const other = vi.fn(async () => {});
    const commit = vi.fn();
    registry.register('bot', { direction: 'bidirectional', send });
    registry.register('other', { direction: 'bidirectional', send: other });
    registry.loadRoutes({ routes: { bot: { adapter: 'other', recipient: 'elsewhere' } } });
    const bridge = new ChannelBridge({ persistSessions: false }, '.', registry, async () => ({
      ok: true,
      response: 'reply',
      commit,
    }));
    bridge.start();
    const message = { adapter: 'bot', sender: 'chat', text: 'hello' };
    send.mockRejectedValueOnce(Error('offline'));
    await bridge.handleMessage(message);
    await vi.waitFor(() => expect(bridge.stats().activePrompts).toBe(0));
    expect(send).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    await bridge.handleMessage(message);
    await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
    await registry.send({ adapter: 'bot', recipient: 'chat', text: 'outbound' });
    expect(other).toHaveBeenCalledOnce();
    bridge.stop();
  });

  it('does not reserve a model slot while waiting for a WeCom acknowledgement', async () => {
    vi.useFakeTimers();
    const registry = new ChannelRegistry();
    const pending = deferred<void>();
    const other = deferred<void>();
    const prompts: string[] = [];
    const ack = vi.fn(() => pending.promise);
    registry.register('wecom', {
      direction: 'bidirectional',
      async send(message) {
        if (message.metadata?.wecomReplyFinish === false) await ack();
      },
    });
    const bridge = new ChannelBridge(
      { persistSessions: false, maxConcurrent: 1 },
      '.',
      registry,
      async ({ prompt }) => {
        prompts.push(prompt);
        if (prompt === 'other') await other.promise;
        return { ok: true, response: prompt };
      },
    );
    try {
      bridge.start();
      await bridge.handleMessage({
        adapter: 'wecom',
        sender: 'one',
        text: 'first',
        metadata: { wecomReplyFrame: { headers: { req_id: 'first' } } },
      });
      await bridge.handleMessage({ adapter: 'wecom', sender: 'two', text: 'other' });
      await vi.advanceTimersByTimeAsync(0);
      expect(prompts).toEqual(['other']);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(prompts).toEqual(['other']);
      other.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(prompts).toEqual(['other', 'first']);
      expect(ack).toHaveBeenCalledOnce();
    } finally {
      pending.resolve();
      other.resolve();
      bridge.stop();
      vi.useRealTimers();
    }
  });

  it('bounds delivery even when an adapter ignores cancellation', async () => {
    vi.useFakeTimers();
    try {
      const registry = new ChannelRegistry();
      const blocked = deferred<void>();
      const send = vi.fn((_message: unknown, _signal?: AbortSignal) => blocked.promise);
      registry.register('bot', { direction: 'outgoing', send });
      const reply = registry.sendReply({ adapter: 'bot', recipient: 'chat', text: 'hi' });
      await vi.advanceTimersByTimeAsync(30000);
      expect(send.mock.calls[0]?.[1]?.aborted).toBe(true);
      expect((await reply).ok).toBe(false);
      blocked.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([31_000, 61_000])('keeps chat order for a reply confirmed at %i ms', async (elapsed) => {
    vi.useFakeTimers();
    const registry = new ChannelRegistry();
    const pending = deferred<void>();
    const history: string[] = [];
    registry.register('feishu', {
      direction: 'bidirectional',
      async send(message) {
        if (message.text === 'first') await pending.promise;
      },
    });
    const bridge = new ChannelBridge(
      { persistSessions: false, maxConcurrent: 1 },
      '.',
      registry,
      async ({ prompt }) => {
        history.push(prompt);
        return {
          ok: true,
          response: prompt,
          commit: async () => {
            history.push(`saved ${prompt}`);
          },
        };
      },
    );
    try {
      bridge.start();
      const message = { adapter: 'feishu', sender: 'one', text: 'first' };
      await bridge.handleMessage(message);
      await bridge.handleMessage({ ...message, text: 'second' });
      await bridge.handleMessage({ ...message, sender: 'two', text: 'other' });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(history).toEqual(['first', 'other', 'saved other']);
      await vi.advanceTimersByTimeAsync(elapsed - 30_000);
      if (elapsed > 60_000) expect(history.slice(3)).toEqual(['second', 'saved second']);
      pending.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(history.slice(3)).toEqual(
        elapsed < 60_000 ? ['saved first', 'second', 'saved second'] : ['second', 'saved second'],
      );
    } finally {
      pending.resolve();
      bridge.stop();
      vi.useRealTimers();
    }
  });

  it('finishes recording a delivered reply before the next session reads history', async () => {
    const registry = new ChannelRegistry();
    const sending = deferred<void>();
    const delivered = deferred<void>();
    const writing = deferred<void>();
    const saved = deferred<void>();
    registry.register('bot', {
      direction: 'bidirectional',
      send: () => {
        sending.resolve();
        return delivered.promise;
      },
    });
    const history: string[] = [];
    const bridge = new ChannelBridge(
      { persistSessions: false },
      '.',
      registry,
      async ({ prompt }) => {
        history.push(prompt);
        return {
          ok: true,
          response: 'reply',
          commit: async () => {
            writing.resolve();
            await saved.promise;
            history.push('saved');
          },
        };
      },
    );
    const message = { adapter: 'bot', sender: 'chat', text: 'first' };
    bridge.start();
    await bridge.handleMessage(message);
    await sending.promise;
    bridge.stop();
    bridge.start();
    await bridge.handleMessage({ ...message, text: 'second' });
    delivered.resolve();
    await writing.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(history).toEqual(['first']);
    saved.resolve();
    await vi.waitFor(() => expect(history).toEqual(['first', 'saved', 'second', 'saved']));
    bridge.stop();
  });

  it('tracks pending runtime starts and continues past a slow listener on reload', async () => {
    vi.useFakeTimers();
    const registry = new ChannelRegistry();
    const pending = deferred<void>();
    try {
      const slow = vi.fn(() => pending.promise);
      const ready = vi.fn(async () => {});
      registry.register('slow', { direction: 'incoming', start: slow });
      registry.register('ready', { direction: 'incoming', start: ready });
      await vi.advanceTimersByTimeAsync(10000);
      expect(registry.getErrors()).toEqual([
        { adapter: 'slow', error: expect.stringContaining('timed out') },
      ]);
      ready.mockClear();
      await Promise.all([registry.startListening(), vi.advanceTimersByTimeAsync(10000)]);
      expect(ready).toHaveBeenCalledOnce();
      expect(registry.getErrors()).toEqual([
        { adapter: 'slow', error: expect.stringContaining('timed out') },
      ]);
      pending.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(slow).toHaveBeenCalledOnce();
      expect(registry.getErrors()).toEqual([]);
    } finally {
      pending.resolve();
      await registry.stopAll();
      vi.useRealTimers();
    }
  });

  it.each([
    'runtime',
    'configured',
  ])('reports a failed %s handoff until the next successful install', async (mode) => {
    const registry = new ChannelRegistry();
    const stop = vi.fn(async () => {}).mockRejectedValueOnce(Error('busy'));
    registry.register('bot', { direction: 'outgoing', stop });
    const install = () =>
      mode === 'runtime'
        ? registry.register('bot', { direction: 'outgoing' })
        : registry.loadAdapter('bot', { type: 'webhook' }, '.');
    await expect(install()).rejects.toThrow('busy');
    expect(registry.getStates()).toMatchObject({ bot: { state: 'error' } });
    expect(registry.getRegistration('bot')).toBeUndefined();
    await install();
    expect(registry.getStates()).toMatchObject({ bot: { state: 'connected' } });
    expect(registry.getErrors()).toEqual([]);
    await registry.stopAll();
  });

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
    await new Promise((resolve) => setImmediate(resolve));
    const starting = registry.startListening();
    const closing = registry.stopAll();
    resume();
    await Promise.all([starting, closing]);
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

  it.each([
    'replace',
    'restart',
    'reuse',
  ])('discards late channel replies after %s', async (mode) => {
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
      registry.unregister('bot');
      await registry.register('bot', mode === 'reuse' ? old : { ...old });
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

  it('keeps webhook permissions per adapter when scoped routes share an alias', async () => {
    const registry = new ChannelRegistry();
    const recipient = 'https://example.test/old';
    safeFetchMock.mockImplementation(async () => new Response('', { status: 200 }));
    await registry.loadConfig(
      {
        adapters: { original: { type: 'webhook', secret: 'fixture' } },
        routes: { ops: { adapter: 'original', recipient } },
      },
      '.',
    );
    const send = () => registry.send({ adapter: 'original', recipient, text: 'hello' });
    expect((await send()).ok).toBe(true);
    await registry.ensureAdapter(
      'replacement',
      {
        adapters: { replacement: { type: 'webhook' } },
        routes: { ops: { adapter: 'replacement', recipient: 'https://example.test/new' } },
      },
      '.',
    );
    expect(registry.resolveMessage({ adapter: 'ops', recipient: '', text: 'hello' })).toMatchObject(
      {
        adapter: 'original',
        recipient,
      },
    );
    expect((await send()).ok).toBe(true);
    expect(
      (
        await registry.send({
          adapter: 'original',
          recipient: 'https://example.test/new',
          text: 'hi',
        })
      ).ok,
    ).toBe(false);
    await registry.ensureAdapter(
      'original',
      { adapters: { original: { type: 'webhook', secret: 'fixture' } }, routes: {} },
      '.',
    );
    expect((await send()).ok).toBe(false);
    expect(safeFetchMock).toHaveBeenCalledTimes(2);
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
