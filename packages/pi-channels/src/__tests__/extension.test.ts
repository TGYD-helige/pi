import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';

const { safeFetchMock } = vi.hoisted(() => ({ safeFetchMock: vi.fn() }));

vi.mock('@amaster.ai/pi-shared', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  safeFetch: safeFetchMock,
}));

vi.mock('../config.js', () => ({
  loadChannelConfig: vi.fn(() => ({
    adapters: {
      webhook: { type: 'webhook' },
    },
    routes: {
      ops: { adapter: 'webhook', recipient: 'https://example.test/hook' },
    },
    bridge: { enabled: false },
  })),
  updateLocalChannelConfig: vi.fn((_cwd: string, update: (config: unknown) => unknown) => {
    update({
      adapters: {
        feishu: { type: 'feishu' },
      },
      routes: {
        ops: { adapter: 'feishu', recipient: '' },
      },
      bridge: { enabled: true },
    });
    return true;
  }),
}));

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const events = new Map<string, (raw: unknown) => unknown>();
const tools = new Map<string, { execute: (id: string, params: unknown) => Promise<unknown> }>();
const commands = new Map<
  string,
  { handler: (args: string | undefined, ctx: unknown) => Promise<void> }
>();

const mockPi = {
  on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
    handlers.set(event, handler);
  }),
  events: {
    emit: vi.fn(),
    on: vi.fn((event: string, handler: (raw: unknown) => unknown) => {
      events.set(event, handler);
    }),
  },
  registerMcpServer: vi.fn(),
  registerTool: vi.fn(
    (tool: { name: string; execute: (id: string, params: unknown) => Promise<unknown> }) => {
      tools.set(tool.name, tool);
    },
  ),
  registerCommand: vi.fn(
    (
      name: string,
      command: { handler: (args: string | undefined, ctx: unknown) => Promise<void> },
    ) => {
      commands.set(name, command);
    },
  ),
};

const { default: piChannelsExtension } = await import('../index.js');
const configModule = await import('../config.js');

function mockCtx(projectTrusted = true) {
  return {
    cwd: '/workspace',
    isProjectTrusted: () => projectTrusted,
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
    },
  };
}

describe('piChannelsExtension', () => {
  beforeEach(() => {
    handlers.clear();
    events.clear();
    tools.clear();
    commands.clear();
    mockPi.on.mockClear();
    mockPi.events.emit.mockClear();
    mockPi.events.on.mockClear();
    mockPi.registerTool.mockClear();
    mockPi.registerCommand.mockClear();
    vi.mocked(configModule.loadChannelConfig).mockClear();
    vi.mocked(configModule.updateLocalChannelConfig).mockClear();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    safeFetchMock.mockReset();
    safeFetchMock.mockImplementation((input, init) => globalThis.fetch(input, init));
  });

  test('registers lifecycle handlers, events, command, and notify tool', () => {
    piChannelsExtension(mockPi as never);

    expect(handlers.has('session_start')).toBe(true);
    expect(handlers.has('session_shutdown')).toBe(true);
    expect(events.has('channel:send')).toBe(true);
    expect(events.has('channel:register')).toBe(true);
    expect(events.has('channel:list')).toBe(true);
    expect(events.has('channel:status')).toBe(true);
    expect(events.has('channel:capture')).toBe(true);
    expect(events.has('channel:reload')).toBe(true);
    expect(commands.has('channel')).toBe(true);
    expect(tools.has('notify')).toBe(true);
  });

  test('concurrent reloads share the actual failure', async () => {
    piChannelsExtension(mockPi as never);
    const ctx = mockCtx();
    await handlers.get('session_start')?.({}, ctx);
    const invalid = { adapters: { bad: { type: 'invalid' } } } as never;
    vi.mocked(configModule.loadChannelConfig)
      .mockReturnValueOnce(invalid)
      .mockReturnValueOnce(invalid);
    const reload = () =>
      new Promise((resolve) => events.get('channel:reload')!({ callback: resolve }));
    const [first, second] = await Promise.all([reload(), reload()]);
    expect(first).toMatchObject({ ok: false });
    expect(second).toEqual(first);
    await handlers.get('session_shutdown')?.({}, ctx);
  });

  test('a force reload during teardown applies changed settings', async () => {
    piChannelsExtension(mockPi as never);
    const ctx = mockCtx();
    await handlers.get('session_start')?.({}, ctx);
    let release!: () => void;
    const stopped = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stop = vi.fn(() => stopped);
    await events.get('channel:register')!({
      name: 'slow',
      adapter: {
        direction: 'incoming',
        stop,
      },
    });
    const reload = () =>
      new Promise((resolve) => events.get('channel:reload')!({ callback: resolve }));
    const first = reload();
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    const status = await new Promise((callback) => events.get('channel:status')?.({ callback }));
    expect(status).toMatchObject({ ok: false });
    expect(status).not.toHaveProperty('connectedAt');
    const changed = { adapters: { changed: { type: 'bad' } } } as never;
    vi.mocked(configModule.loadChannelConfig)
      .mockReturnValueOnce(changed)
      .mockReturnValueOnce(changed);
    const second = reload();
    release();
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: false, error: expect.stringContaining('changed') });
    await handlers.get('session_shutdown')?.({}, ctx);
  });

  test('shutdown cancels a pending reload and a new session rebuilds the same config', async () => {
    piChannelsExtension(mockPi as never);
    const ctx = mockCtx();
    await handlers.get('session_start')?.({}, ctx);
    const reloading = new Promise((resolve) =>
      events.get('channel:reload')!({ callback: resolve }),
    );
    await handlers.get('session_shutdown')?.({}, ctx);
    expect(await reloading).toMatchObject({ ok: false });
    const next = mockCtx();
    await handlers.get('session_start')?.({}, next);
    expect(next.ui.setStatus).toHaveBeenCalledWith('pi-channels', 'channels: 1');
    await handlers.get('session_shutdown')?.({}, next);
  });

  test('notify list shows configured adapters and routes after session_start', async () => {
    piChannelsExtension(mockPi as never);
    const ctx = mockCtx();
    await handlers.get('session_start')?.({}, ctx);

    const result = (await tools.get('notify')?.execute('call-1', { action: 'list' })) as {
      content: Array<{ text: string }>;
    };

    expect(result.content[0]!.text).toContain('webhook adapter');
    expect(result.content[0]!.text).toContain(
      'ops route -> webhook -> https://example.test/[redacted]',
    );
    expect(ctx.ui.setStatus).toHaveBeenCalledWith('pi-channels', 'channels: 1');
  });

  test('notify list does not expose webhook path or query credentials', async () => {
    vi.mocked(configModule.loadChannelConfig).mockReturnValueOnce({
      adapters: { webhook: { type: 'webhook' } },
      routes: {
        ops: {
          adapter: 'webhook',
          recipient: 'https://example.test/hooks/path-secret?token=query-secret',
        },
      },
      bridge: { enabled: false },
    });
    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());

    const result = (await tools.get('notify')?.execute('call-1', {
      action: 'list-routes',
    })) as { content: Array<{ text: string }> };

    expect(result.content[0]!.text).toContain('https://example.test/[redacted]');
    expect(result.content[0]!.text).not.toContain('path-secret');
    expect(result.content[0]!.text).not.toContain('query-secret');
  });

  test('notify supports route and adapter list action aliases', async () => {
    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());

    const routeResult = (await tools.get('notify')?.execute('call-1', {
      action: 'list-routes',
    })) as { content: Array<{ text: string }> };
    const adapterResult = (await tools.get('notify')?.execute('call-2', {
      action: 'list-adapters',
    })) as { content: Array<{ text: string }> };

    expect(routeResult.content[0]!.text).toContain(
      'ops route -> webhook -> https://example.test/[redacted]',
    );
    expect(routeResult.content[0]!.text).not.toContain('webhook adapter');
    expect(adapterResult.content[0]!.text).toContain('webhook adapter');
    expect(adapterResult.content[0]!.text).not.toContain('ops route');
  });

  test('channel:reload reloads config for the active session', async () => {
    const loadChannelConfig = vi.mocked(configModule.loadChannelConfig);

    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());
    const callback = vi.fn();
    events.get('channel:reload')?.({ callback });

    await vi.waitFor(() => {
      expect(callback).toHaveBeenCalledWith({ ok: true });
    });
    expect(loadChannelConfig).toHaveBeenCalledTimes(2);
  });

  test('channel:reload reports when no session is active', async () => {
    piChannelsExtension(mockPi as never);
    const callback = vi.fn();

    events.get('channel:reload')?.({ callback });

    expect(callback).toHaveBeenCalledWith({
      ok: false,
      error: 'pi-channels session is not active.',
    });
  });

  test('channel:reload can activate from a host-provided cwd', async () => {
    piChannelsExtension(mockPi as never);
    const callback = vi.fn();

    events.get('channel:reload')?.({ cwd: '/workspace', callback });

    await vi.waitFor(() => {
      expect(callback).toHaveBeenCalledWith({ ok: true });
    });
    const statusCallback = vi.fn();
    events.get('channel:status')?.({ callback: statusCallback });
    expect(statusCallback).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        active: true,
        cwd: '/workspace',
      }),
    );
  });

  test.each([
    'channel:send',
    'channel:ensure-listening',
  ])('%s rejects the losing configuration instead of using the winning connection', async (event) => {
    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, { ...mockCtx(), cwd: '/first' });
    let release!: () => void;
    const stopped = new Promise<void>((resolve) => {
      release = resolve;
    });
    events.get('channel:register')?.({
      name: 'hook',
      adapter: { direction: 'outgoing', stop: () => stopped },
    });
    safeFetchMock.mockResolvedValue(new Response('', { status: 200 }));
    const invoke = (name: string) =>
      new Promise((callback) =>
        events.get(event)?.({
          adapter: event === 'channel:send' ? 'ops' : 'hook',
          cwd: `/${name}`,
          recipient: '',
          text: name,
          config: {
            adapters: { hook: { type: 'webhook', headers: { 'X-Account': name } } },
            routes: { ops: { adapter: 'hook', recipient: `https://example.test/${name}` } },
          },
          callback,
        }),
      );
    const first = invoke('first');
    const second = invoke('second');
    release();
    expect(await first).toEqual({ ok: true });
    expect(await second).toMatchObject({ ok: false });
    const status = vi.fn();
    events.get('channel:status')?.({ callback: status });
    expect(status).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/first' }));
    if (event === 'channel:send') {
      expect(safeFetchMock).toHaveBeenCalledExactlyOnceWith(
        'https://example.test/first',
        expect.objectContaining({
          headers: expect.objectContaining({ 'X-Account': 'first' }),
          body: expect.stringContaining('"text":"first"'),
        }),
        expect.anything(),
      );
    }
  });

  test('publishes a new adapter and its routes together for concurrent unscoped sends', async () => {
    piChannelsExtension(mockPi as never);
    safeFetchMock.mockImplementation(async () => new Response('', { status: 200 }));
    const connectOther = () =>
      new Promise((callback) =>
        events.get('channel:ensure-listening')?.({
          adapter: 'other',
          config: {
            adapters: { other: { type: 'webhook' }, hook: { type: 'webhook' } },
            routes: { ops: { adapter: 'hook', recipient: 'https://example.test/old' } },
          },
          callback,
        }),
      );
    const send = (config?: unknown) =>
      new Promise((callback) =>
        events.get('channel:send')?.({
          adapter: 'ops',
          recipient: '',
          text: 'hi',
          config,
          callback,
        }),
      );
    await connectOther();
    const configured = send({
      adapters: { hook: { type: 'webhook', method: 'PUT' } },
      routes: { ops: { adapter: 'hook', recipient: 'https://example.test/new' } },
    });
    expect(await Promise.all([configured, send()])).toEqual([{ ok: true }, { ok: true }]);
    await connectOther();
    expect(await send()).toEqual({ ok: true });
    expect(safeFetchMock.mock.calls.map(([url, request]) => [url, request.method])).toEqual([
      ['https://example.test/new', 'PUT'],
      ['https://example.test/new', 'PUT'],
      ['https://example.test/new', 'PUT'],
    ]);
  });

  test('checks each scoped destination against its own routes when credentials are shared', async () => {
    piChannelsExtension(mockPi as never);
    safeFetchMock.mockImplementation(async () => new Response('', { status: 200 }));
    const send = (name: string, recipient = '') =>
      new Promise((callback) =>
        events.get('channel:send')?.({
          adapter: 'ops',
          recipient,
          text: name,
          config: {
            adapters: { hook: { type: 'webhook', headers: { 'X-Account': 'shared' } } },
            routes: { ops: { adapter: 'hook', recipient: `https://example.test/${name}` } },
          },
          callback,
        }),
      );
    const results = await Promise.all([
      send('first'),
      send('blocked', 'https://example.test/second'),
      send('second'),
    ]);
    expect(results).toMatchObject([{ ok: true }, { ok: false }, { ok: true }]);
    expect(safeFetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://example.test/first',
      'https://example.test/second',
    ]);
  });

  test('channel:send can send with scoped config without loading unrelated adapters', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    piChannelsExtension(mockPi as never);
    const callback = vi.fn();

    events.get('channel:send')?.({
      adapter: 'ops',
      recipient: '',
      text: 'hello',
      config: {
        adapters: {
          webhook: { type: 'webhook' },
          broken: { type: 'missing-adapter' },
        },
        routes: {
          ops: { adapter: 'webhook', recipient: 'https://example.test/hook' },
          brokenOps: { adapter: 'broken', recipient: 'unused' },
        },
      },
      cwd: '/workspace',
      callback,
    });

    await vi.waitFor(() => {
      expect(callback).toHaveBeenCalledWith({ ok: true });
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.test/hook',
      expect.objectContaining({
        method: 'POST',
      }),
    );
  });

  test('listener retries report the current attempt without clearing another adapter’s failure', async () => {
    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());
    let offline = true;
    for (const name of ['first', 'second']) {
      events.get('channel:register')?.({
        name,
        adapter: {
          direction: 'incoming',
          async start() {
            if (offline) throw Error('offline');
          },
        },
      });
    }
    const listen = (adapter: string) =>
      new Promise((callback) => events.get('channel:ensure-listening')?.({ adapter, callback }));
    const status = () => new Promise((callback) => events.get('channel:status')?.({ callback }));
    expect(await listen('first')).toMatchObject({
      ok: false,
      error: expect.stringContaining('offline'),
    });
    offline = false;
    expect(await listen('first')).toEqual({ ok: true });
    expect(await status()).toMatchObject({
      ok: false,
      errors: [{ adapter: 'second' }],
      adapterStates: { first: { state: 'connected' }, second: { state: 'error' } },
    });
    expect(await listen('second')).toEqual({ ok: true });
    expect(await status()).toMatchObject({ ok: true, errors: [] });
    await handlers.get('session_shutdown')?.({}, mockCtx());
  });

  test('an invalid scoped request leaves the live connection healthy', async () => {
    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());
    const result = await new Promise((callback) =>
      events.get('channel:ensure-listening')?.({
        adapter: 'webhook',
        config: { adapters: { webhook: { type: 'typo' } } },
        callback,
      }),
    );
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Unknown adapter') });
    const status = await new Promise((callback) => events.get('channel:status')?.({ callback }));
    expect(status).toMatchObject({
      ok: true,
      errors: [],
      adapterStates: { webhook: { state: 'connected' } },
    });
    await handlers.get('session_shutdown')?.({}, mockCtx());
  });

  test('channel:status reports active session health', async () => {
    piChannelsExtension(mockPi as never);
    const inactiveCallback = vi.fn();

    events.get('channel:status')?.({ callback: inactiveCallback });

    expect(inactiveCallback).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: false,
        active: false,
        bridgeActive: false,
      }),
    );

    await handlers.get('session_start')?.({}, mockCtx());
    const activeCallback = vi.fn();

    events.get('channel:status')?.({ callback: activeCallback });

    expect(activeCallback).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        active: true,
        cwd: '/workspace',
        bridgeActive: false,
        adapterStates: expect.objectContaining({
          webhook: expect.objectContaining({ state: 'connected' }),
        }),
      }),
    );
    expect(activeCallback.mock.calls[0]?.[0]).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ name: 'webhook', type: 'adapter' }),
        expect.objectContaining({ name: 'ops', type: 'route' }),
      ]),
    });
  });

  test('session_start can skip channel autostart when managed by the host app', async () => {
    vi.stubEnv('PI_CHANNELS_DISABLE_SESSION_AUTOSTART', '1');
    piChannelsExtension(mockPi as never);

    await handlers.get('session_start')?.({}, mockCtx());
    const callback = vi.fn();
    events.get('channel:status')?.({ callback });

    expect(callback).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: false,
        active: false,
        bridgeActive: false,
      }),
    );
    expect(configModule.loadChannelConfig).not.toHaveBeenCalled();
  });

  test('channel:reload preserves project trust when session autostart is disabled', async () => {
    vi.stubEnv('PI_CHANNELS_DISABLE_SESSION_AUTOSTART', '1');
    piChannelsExtension(mockPi as never);

    await handlers.get('session_start')?.({}, mockCtx(true));
    const callback = vi.fn();
    events.get('channel:reload')?.({ callback });

    await vi.waitFor(() => {
      expect(callback).toHaveBeenCalledWith({ ok: true });
    });
    expect(configModule.loadChannelConfig).toHaveBeenCalledWith('/workspace', true);
  });

  test('channel:capture resolves with matching incoming token', async () => {
    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());
    const callback = vi.fn();

    events.get('channel:capture')?.({
      adapter: 'feishu',
      captureToken: 'capture-token',
      timeoutMs: 5_000,
      callback,
    });
    events.get('channel:register')?.({
      name: 'feishu',
      adapter: {
        direction: 'bidirectional',
        start: (onMessage: (message: unknown) => void) => {
          onMessage({
            adapter: 'feishu',
            sender: 'oc_group',
            text: 'hello capture-token',
            metadata: {
              chatId: 'oc_group',
            },
          });
          return Promise.resolve();
        },
      },
    });

    await vi.waitFor(() => {
      expect(callback).toHaveBeenCalledWith({
        ok: true,
        message: expect.objectContaining({
          adapter: 'feishu',
          sender: 'oc_group',
          text: 'hello capture-token',
        }),
      });
    });
  });

  test('an idle outgoing-only Work session is reclaimable', async () => {
    const { registerFeature } = await import('../roam.js');
    let retained!: () => boolean;
    registerFeature({
      sessionId: 'outgoing',
      listen: mockPi.on,
      events: mockPi.events,
      tool: mockPi.registerTool,
      command: mockPi.registerCommand,
      retainWhile(fn: () => boolean) {
        retained = fn;
      },
    } as never);
    vi.mocked(configModule.loadChannelConfig).mockReturnValueOnce({
      adapters: { webhook: { type: 'webhook' } },
      routes: {},
      bridge: { enabled: true },
    });
    try {
      await handlers.get('session_start')?.({}, mockCtx(false));
      expect(retained()).toBe(false);
    } finally {
      await handlers.get('session_shutdown')?.({}, mockCtx(false));
    }
  });

  async function roamBridge() {
    const home = await mkdtemp(join(tmpdir(), 'pi-channels-roam-'));
    vi.stubEnv('PI_AGENT_HOME', home);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const start = (persistSessions: boolean) => {
      vi.mocked(configModule.loadChannelConfig).mockReturnValueOnce({
        adapters: {},
        routes: {},
        bridge: { enabled: true, persistSessions },
      });
    };
    const { registerFeature } = await import('../roam.js');
    const model = { provider: 'fixture', id: 'test' };
    const streamSimple = vi.fn((_model: unknown, _context: unknown) => ({
      result: async () => ({
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'model reply' }],
      }),
    }));
    const documents = new Map<string, object>();
    const document = vi.fn(async ({ key, value }: { key: string; value?: object | null }) => {
      if (value === undefined) return documents.get(key);
      if (value === null) documents.delete(key);
      else documents.set(key, value);
    });
    const boot = async (persist = true) => {
      start(persist);
      registerFeature({
        sessionId: 'test',
        document,
        listen: mockPi.on,
        events: mockPi.events,
        tool: mockPi.registerTool,
        command: mockPi.registerCommand,
        modelContext: () => ({ registry: { getAll: () => [model], streamSimple }, model }),
      } as never);
      await handlers.get('session_start')?.({}, mockCtx(false));

      events.get('channel:register')?.({
        name: 'custom',
        adapter: {
          direction: 'bidirectional',
          send,
          start: async (fn: typeof receive) => {
            receive = fn;
          },
        },
      });
    };
    const send = vi.fn(async (_message: { text: string }) => {});
    let receive!: (msg: unknown) => void;
    const ask = async (sender: string, text: string, image?: string) => {
      const expected = send.mock.calls.length + 1;
      const attachments = image ? [{ type: 'image', path: image }] : undefined;
      receive({ adapter: 'custom', sender, text, attachments });
      // Delivery precedes the history commit. Wait for both before restarting the host.
      await vi.waitFor(async () => {
        expect(send).toHaveBeenCalledTimes(expected);
        const ctx = mockCtx(false);
        await commands.get('channel')!.handler('bridge status', ctx);
        expect(ctx.ui.notify).toHaveBeenCalledWith(
          expect.stringContaining('Active prompts: 0'),
          'info',
        );
      });
      return send.mock.calls[expected - 1]![0].text;
    };
    onTestFinished(async () => {
      await handlers.get('session_shutdown')?.({}, mockCtx(false));
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    });
    return { home, boot, ask, streamSimple, document };
  }

  test('Roam isolates incoming conversations and clears the shared history on /new', async () => {
    const { document, boot, ask, streamSimple } = await roamBridge();
    await boot();
    expect(await ask('room:alice', 'first question')).toBe('model reply');
    await handlers.get('session_shutdown')?.({}, mockCtx(false));
    await boot();
    await ask('bob', 'second question');
    expect(JSON.stringify(streamSimple.mock.calls[1])).not.toContain('first question');
    await handlers.get('session_shutdown')?.({}, mockCtx(false));
    document.mockClear();
    await boot(false);
    await ask('room:bob', '/new');
    expect(document).not.toHaveBeenCalled();
    await handlers.get('session_shutdown')?.({}, mockCtx(false));
    await boot();
    await ask('room:bob', 'follow up');
    expect(JSON.stringify(streamSimple.mock.calls[2])).toContain('first question');
    await ask('room:bob', '/new');
    await handlers.get('session_shutdown')?.({}, mockCtx(false));
    await boot();
    await ask('room:bob', 'another question');
    expect(streamSimple).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(streamSimple.mock.calls[3])).not.toContain('first question');
  });

  test('Roam keeps a delivered turn in memory until the next Durable write succeeds', async () => {
    const { document, boot, ask, streamSimple } = await roamBridge();
    await boot();
    document.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('write failed'));
    expect(await ask('room', 'first')).toBe('model reply');
    await ask('room', 'second');
    expect(JSON.stringify(streamSimple.mock.calls[1])).toContain('first');
    await handlers.get('session_shutdown')?.({}, mockCtx(false));
    await boot();
    await ask('room', 'third');
    expect(JSON.stringify(streamSimple.mock.calls[2])).toContain('first');
    expect(JSON.stringify(streamSimple.mock.calls[2])).toContain('second');
  });

  test('Roam distinguishes attachment, model and history failures without exposing private data', async () => {
    const { document, home, boot, ask, streamSimple } = await roamBridge();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    await boot();
    expect(await ask('room', 'secret', join(home, 'secret.png'))).toMatch(/attachment/i);
    expect(streamSimple).not.toHaveBeenCalled();
    streamSimple.mockImplementationOnce(() => {
      throw Error('secret provider response');
    });
    expect(await ask('room', 'secret')).toMatch(/model/i);
    expect(await ask('room', 'hello')).toBe('model reply');
    document.mockRejectedValueOnce(Error('secret invalid history'));
    expect(await ask('room', 'secret')).toMatch(/history/i);
    expect(streamSimple).toHaveBeenCalledTimes(2);
    for (const stage of ['attachment', 'model', 'history']) {
      expect(log).toHaveBeenCalledWith(expect.stringContaining('[pi-channels] ' + stage));
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
  });

  test('emits channel:turn for incoming bridge messages', async () => {
    vi.mocked(configModule.loadChannelConfig).mockReturnValueOnce({
      adapters: {
        feishu: { type: 'feishu' },
      },
      routes: {},
      bridge: { enabled: true },
    });
    const send = vi.fn(() => Promise.resolve());

    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());
    events.get('channel:register')?.({
      name: 'feishu',
      adapter: {
        direction: 'bidirectional',
        send,
        start: (onMessage: (message: unknown) => void) => {
          onMessage({
            adapter: 'feishu',
            sender: 'oc_group:user',
            text: '/status',
            metadata: {
              chatId: 'oc_group',
              chatName: '测试群',
            },
          });
          return Promise.resolve();
        },
      },
    });

    await vi.waitFor(() => {
      expect(mockPi.events.emit).toHaveBeenCalledWith(
        'channel:turn',
        expect.objectContaining({
          sessionId: 'oc_group',
          adapter: 'feishu',
          recipient: 'oc_group',
          userMessage: '/status',
          title: '测试群',
        }),
      );
    });
  });

  test('notify send routes through webhook aliases', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());

    const result = (await tools.get('notify')?.execute('call-1', {
      action: 'send',
      adapter: 'ops',
      text: 'hello',
      source: 'unit',
    })) as { content: Array<{ text: string }> };

    expect(result.content[0]!.text).toBe('Sent via "ops".');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.test/hook',
      expect.objectContaining({
        method: 'POST',
      }),
    );
    const [, request] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(request.body))).toEqual({
      text: 'hello',
      source: 'unit',
      timestamp: expect.any(String),
    });
  });

  test('reports a missing raw payload without attempting webhook delivery', async () => {
    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')!({}, mockCtx());
    const result = await tools
      .get('notify')!
      .execute('notify', { action: 'send', adapter: 'ops', payloadMode: 'raw', method: 'POST' });
    expect(result).toMatchObject({
      isError: true,
      content: [
        {
          text: '[invalid_request] The request was rejected before sending. Set json for a webhook raw payload or use envelope mode.',
        },
      ],
      structuredContent: { error: { code: 'invalid_request' } },
    });
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  test('notify rejects local channels plugin selector as a send target', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());

    const result = (await tools.get('notify')?.execute('call-1', {
      action: 'send',
      adapter: '@local:channels',
      text: 'hello',
    })) as { content: Array<{ text: string }> };

    expect(result.content[0]!.text).toBe(
      '[invalid_adapter] @local:channels selects the plugin, not a route. Use one of these channel route mentions: @local:channels_webhook:ops.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('notify maps provider-scoped local channel route mentions to route aliases', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());

    const result = (await tools.get('notify')?.execute('call-1', {
      action: 'send',
      adapter: '@local:channels_webhook:ops',
      text: 'hello',
    })) as { content: Array<{ text: string }> };

    expect(result.content[0]!.text).toBe('Sent via "ops".');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.test/hook',
      expect.objectContaining({
        method: 'POST',
      }),
    );
  });

  test('notify maps split local channel provider and recipient route aliases to routes', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());

    const result = (await tools.get('notify')?.execute('call-1', {
      action: 'send',
      adapter: 'local:channels_webhook',
      recipient: 'ops',
      text: 'hello',
    })) as { content: Array<{ text: string }> };

    expect(result.content[0]!.text).toBe('Sent via "ops" to ops.');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.test/hook',
      expect.objectContaining({
        method: 'POST',
      }),
    );
  });

  test('notify maps adapter plus recipient route aliases to routes', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());

    const result = (await tools.get('notify')?.execute('call-1', {
      action: 'send',
      adapter: 'webhook',
      recipient: 'ops',
      text: 'hello',
    })) as { content: Array<{ text: string }> };

    expect(result.content[0]!.text).toBe('Sent via "ops" to ops.');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.test/hook',
      expect.objectContaining({
        method: 'POST',
      }),
    );
  });

  test('notify rejects provider-scoped local channel route mentions with the wrong adapter', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());

    const result = (await tools.get('notify')?.execute('call-1', {
      action: 'send',
      adapter: '@local:channels_wecom:ops',
      text: 'hello',
    })) as { content: Array<{ text: string }> };

    expect(result.content[0]!.text).toBe(
      '[invalid_adapter] Channel route "ops" uses adapter "webhook", not "wecom".',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('channel:register can add runtime adapters and channel:send can use them', async () => {
    const send = vi.fn(() => Promise.resolve());
    const callback = vi.fn();

    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());
    events.get('channel:register')?.({
      name: 'custom',
      adapter: { direction: 'outgoing', send },
      callback,
    });

    expect(callback).toHaveBeenCalledWith(true);
    await events.get('channel:send')?.({
      adapter: 'custom',
      recipient: 'room',
      text: 'hello',
      callback,
    });

    expect(send).toHaveBeenCalledWith({
      adapter: 'custom',
      recipient: 'room',
      text: 'hello',
    });
  });

  test('incoming messages fill the only empty route recipient for that adapter', async () => {
    const updateLocalChannelConfig = vi.mocked(configModule.updateLocalChannelConfig);

    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());
    events.get('channel:register')?.({
      name: 'feishu',
      adapter: {
        direction: 'bidirectional',
        start: (onMessage: (message: unknown) => void) => {
          onMessage({
            adapter: 'feishu',
            sender: 'oc_group',
            text: 'hello',
            metadata: {
              chatId: 'oc_group',
            },
          });
          return Promise.resolve();
        },
      },
    });

    expect(updateLocalChannelConfig).toHaveBeenCalled();
    const update = updateLocalChannelConfig.mock.calls.at(-1)?.[1];
    expect(
      update?.({
        adapters: {
          feishu: { type: 'feishu' },
        },
        routes: {
          ops: { adapter: 'feishu', recipient: '' },
        },
        bridge: { enabled: true },
      }),
    ).toMatchObject({
      routes: {
        ops: { adapter: 'feishu', recipient: 'oc_group', capture: false },
      },
    });
  });

  test('incoming messages fill the pending capture route when multiple routes are empty', async () => {
    const updateLocalChannelConfig = vi.mocked(configModule.updateLocalChannelConfig);

    piChannelsExtension(mockPi as never);
    await handlers.get('session_start')?.({}, mockCtx());
    events.get('channel:register')?.({
      name: 'feishu',
      adapter: {
        direction: 'bidirectional',
        start: (onMessage: (message: unknown) => void) => {
          onMessage({
            adapter: 'feishu',
            sender: 'oc_group_2',
            text: 'hello',
            metadata: {
              chatId: 'oc_group_2',
              chatName: '二号群',
            },
          });
          return Promise.resolve();
        },
      },
    });

    const update = updateLocalChannelConfig.mock.calls.at(-1)?.[1];
    expect(
      update?.({
        adapters: {
          feishu: { type: 'feishu' },
        },
        routes: {
          ops: { adapter: 'feishu', recipient: '' },
          ops2: { adapter: 'feishu', recipient: '', capture: true },
        },
        bridge: { enabled: true },
      }),
    ).toMatchObject({
      routes: {
        ops: { adapter: 'feishu', recipient: '' },
        ops2: {
          adapter: 'feishu',
          recipient: 'oc_group_2',
          name: '二号群',
          capture: false,
        },
      },
    });
  });
});
