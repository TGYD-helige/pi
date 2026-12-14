import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, test, vi } from 'vitest';
import { acquireBridgeLock, PersistentFeishuStateStore } from '../persistent-state.js';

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

  it('persistent bridge mode skips in-process Feishu listening and supports /channel bridge bind and unbind', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'pi-channels-ext-persistent-'));
    const stateDir = mkdtempSync(join(tmpdir(), 'pi-channels-ext-state-'));
    const { ChannelRegistry } = await import('../registry.js');
    const startListeningSpy = vi
      .spyOn(ChannelRegistry.prototype, 'startListening')
      .mockResolvedValue(undefined);
    try {
      vi.mocked(configModule.loadChannelConfig).mockReturnValue({
        adapters: {
          'feishu-ops': {
            type: 'feishu',
            appId: 'cli_test',
            appSecret: 'sec_test',
            eventMode: 'websocket',
          },
          webhook: { type: 'webhook' },
        },
        routes: {},
        bridge: {
          enabled: true,
          mode: 'persistent',
          persistentAdapter: 'feishu-ops',
          stateDir,
        },
      });

      piChannelsExtension(mockPi as never);
      const ctx = {
        cwd,
        isProjectTrusted: () => true,
        sessionManager: {
          getSessionId: () => 'sess-current',
          getSessionFile: () => join(cwd, 'current.jsonl'),
        },
        ui: {
          notify: vi.fn(),
          setStatus: vi.fn(),
        },
      };

      await handlers.get('session_start')?.({}, ctx);
      // Neither the persistent Feishu adapter nor the outgoing-only webhook starts listening.
      expect(startListeningSpy).not.toHaveBeenCalled();

      // channel:ensure-listening must also honor persistent delegation, even when a caller
      // passes a scoped config omitting `bridge`.
      const ensureResult = await new Promise((resolveCb) => {
        events.get('channel:ensure-listening')?.({
          adapter: 'feishu-ops',
          config: {
            adapters: {
              'feishu-ops': {
                type: 'feishu',
                appId: 'cli_test',
                appSecret: 'sec_test',
                eventMode: 'websocket',
              },
            },
            routes: {},
          },
          cwd,
          callback: resolveCb,
        });
      });
      expect(startListeningSpy).not.toHaveBeenCalled();
      expect(ensureResult).toEqual({ ok: true });

      // Binding without explicit file inherits current session; explicit file preserves spaces.
      await commands.get('channel')?.handler('bridge bind oc_demo_chat', ctx);
      await commands
        .get('channel')
        ?.handler('bridge bind oc_other_chat My Workspace/other.jsonl', ctx);
      const store = new PersistentFeishuStateStore(stateDir, 'feishu-ops');
      const afterBind = await store.read();
      expect(afterBind.bindings.oc_demo_chat).toMatchObject({
        chatId: 'oc_demo_chat',
        sessionId: 'sess-current',
        sessionFile: join(cwd, 'current.jsonl'),
      });
      expect(afterBind.bindings.oc_other_chat).toMatchObject({
        chatId: 'oc_other_chat',
        sessionId: 'oc_other_chat',
        sessionFile: join(cwd, 'My Workspace', 'other.jsonl'),
      });

      await commands.get('channel')?.handler('bridge status', ctx);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining('Bridge active: false'),
        'info',
      );
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining('Persistent mode (feishu-ops): stopped'),
        'info',
      );
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining('Persistent bindings: 2'),
        'info',
      );

      await commands.get('channel')?.handler('bridge unbind oc_demo_chat', ctx);
      const afterUnbind = await store.read();
      expect(afterUnbind.bindings.oc_demo_chat).toBeUndefined();
    } finally {
      startListeningSpy.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('default cli mode skips Feishu when a live persistent lock exists while still starting sibling bidirectional adapters', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'pi-channels-ext-live-'));
    const stateDir = mkdtempSync(join(tmpdir(), 'pi-channels-ext-live-state-'));
    const { ChannelRegistry } = await import('../registry.js');
    const startListeningSpy = vi
      .spyOn(ChannelRegistry.prototype, 'startListening')
      .mockResolvedValue(undefined);
    const lock = await acquireBridgeLock({
      stateDir,
      cwd,
      adapterName: 'feishu',
      pid: process.pid,
    });
    try {
      vi.mocked(configModule.loadChannelConfig).mockReturnValue({
        adapters: {
          feishu: {
            type: 'feishu',
            appId: 'cli_test',
            appSecret: 'sec_test',
            eventMode: 'websocket',
          },
          dingtalk: {
            type: 'dingtalk',
            clientId: 'dt_id',
            clientSecret: 'dt_secret',
          },
        },
        routes: {},
        bridge: {
          enabled: true,
          stateDir,
        },
      });

      piChannelsExtension(mockPi as never);
      const ctx = {
        cwd,
        isProjectTrusted: () => true,
        ui: {
          notify: vi.fn(),
          setStatus: vi.fn(),
        },
      };

      await handlers.get('session_start')?.({}, ctx);
      expect(startListeningSpy).toHaveBeenCalledTimes(1);
      expect(startListeningSpy).toHaveBeenCalledWith('dingtalk');
    } finally {
      await lock.release();
      startListeningSpy.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('claims the shared bridge lock when interactive CLI opens Feishu, blocking a concurrent daemon until session_shutdown', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'pi-channels-ext-claim-'));
    const stateDir = mkdtempSync(join(tmpdir(), 'pi-channels-ext-claim-state-'));
    const { ChannelRegistry } = await import('../registry.js');
    const startListeningSpy = vi
      .spyOn(ChannelRegistry.prototype, 'startListening')
      .mockResolvedValue(undefined);
    try {
      vi.mocked(configModule.loadChannelConfig).mockReturnValue({
        adapters: {
          feishu: {
            type: 'feishu',
            appId: 'cli_test',
            appSecret: 'sec_test',
            eventMode: 'websocket',
          },
        },
        routes: {},
        bridge: {
          enabled: true,
          stateDir,
        },
      });

      piChannelsExtension(mockPi as never);
      const ctx = {
        cwd,
        isProjectTrusted: () => true,
        ui: {
          notify: vi.fn(),
          setStatus: vi.fn(),
        },
      };

      await handlers.get('session_start')?.({}, ctx);
      expect(startListeningSpy).toHaveBeenCalledTimes(1);

      // `/channel bridge status` must recognize CLI owns the lock itself rather than reporting a daemon.
      await commands.get('channel')?.handler('bridge status', ctx);
      const statusMsg = vi.mocked(ctx.ui.notify).mock.calls.at(-1)?.[0];
      expect(statusMsg).toContain('Bridge active: true');
      expect(statusMsg).not.toContain('Persistent mode');

      // A standalone persistent daemon attempting to claim the same lock must be rejected.
      await expect(
        acquireBridgeLock({
          stateDir,
          cwd,
          adapterName: 'feishu',
        }),
      ).rejects.toThrow(/already running/);

      // Releasing via session_shutdown allows a persistent daemon to take ownership.
      await handlers.get('session_shutdown')?.({}, ctx);
      const daemonLock = await acquireBridgeLock({
        stateDir,
        cwd,
        adapterName: 'feishu',
      });
      await daemonLock.release();
    } finally {
      await handlers.get('session_shutdown')?.(
        {},
        { cwd, ui: { notify: vi.fn(), setStatus: vi.fn() } },
      );
      startListeningSpy.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('surfaces non-busy lock errors instead of silently delegating, and rejects invalid ensure-listening configs', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'pi-channels-ext-lockerr-'));
    const blockingFile = join(cwd, 'not-a-dir');
    writeFileSync(blockingFile, 'file', 'utf-8');
    const { ChannelRegistry } = await import('../registry.js');
    const startListeningSpy = vi
      .spyOn(ChannelRegistry.prototype, 'startListening')
      .mockResolvedValue(undefined);
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      vi.mocked(configModule.loadChannelConfig).mockReturnValue({
        adapters: {
          feishu: {
            type: 'feishu',
            appId: 'cli_test',
            appSecret: 'sec_test',
            eventMode: 'websocket',
          },
        },
        routes: {},
        bridge: {
          enabled: true,
          stateDir: blockingFile,
        },
      });

      piChannelsExtension(mockPi as never);
      const ctx = {
        cwd,
        isProjectTrusted: () => true,
        ui: {
          notify: vi.fn(),
          setStatus: vi.fn(),
        },
      };

      // 1) session_start with unwritable/non-directory stateDir must warn instead of silently delegating.
      await handlers.get('session_start')?.({}, ctx);
      expect(startListeningSpy).not.toHaveBeenCalled();
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining('pi-channels: feishu:'),
        'warning',
      );

      // 2) channel:ensure-listening with unwritable stateDir must return { ok: false, error }.
      const ensureListener = events.get('channel:ensure-listening');
      expect(ensureListener).toBeTypeOf('function');
      const lockErrResult = await new Promise<{ ok: boolean; error?: string }>((resolveResult) => {
        ensureListener?.({
          adapter: 'feishu',
          cwd,
          config: {
            adapters: {
              feishu: {
                type: 'feishu',
                appId: 'cli_test',
                appSecret: 'sec_test',
                eventMode: 'websocket',
              },
            },
            bridge: { enabled: true, stateDir: blockingFile },
          },
          callback: resolveResult,
        });
      });
      expect(lockErrResult.ok).toBe(false);
      expect(lockErrResult.error).toBeTruthy();

      // 3) Read-only stateDir (lock missing on inspect, EACCES on acquire) must surface lock error.
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const roStateDir = mkdtempSync(join(tmpdir(), 'pi-channels-ext-ro-'));
        chmodSync(roStateDir, 0o555);
        try {
          const roResult = await new Promise<{ ok: boolean; error?: string }>((resolveResult) => {
            ensureListener?.({
              adapter: 'feishu',
              cwd,
              config: {
                adapters: {
                  feishu: {
                    type: 'feishu',
                    appId: 'cli_test',
                    appSecret: 'sec_test',
                    eventMode: 'websocket',
                  },
                },
                bridge: { enabled: true, stateDir: roStateDir },
              },
              callback: resolveResult,
            });
          });
          expect(roResult.ok).toBe(false);
          expect(roResult.error).toBeTruthy();
        } finally {
          chmodSync(roStateDir, 0o755);
          rmSync(roStateDir, { recursive: true, force: true });
        }
      }

      // 4) channel:ensure-listening with a missing adapter config must fail without restarting the old adapter,
      // and a subsequent retry with the restored valid config must succeed.
      const validStateDir = join(cwd, 'valid-state');
      const rejectedCfgResult = await new Promise<{ ok: boolean; error?: string }>(
        (resolveResult) => {
          ensureListener?.({
            adapter: 'feishu',
            cwd,
            config: {
              adapters: {},
              bridge: { enabled: true, stateDir: validStateDir },
            },
            callback: resolveResult,
          });
        },
      );
      expect(rejectedCfgResult.ok).toBe(false);
      expect(rejectedCfgResult.error).toContain('No adapter config "feishu"');
      expect(startListeningSpy).not.toHaveBeenCalled();

      const recoveredResult = await new Promise<{ ok: boolean; error?: string }>(
        (resolveResult) => {
          ensureListener?.({
            adapter: 'feishu',
            cwd,
            config: {
              adapters: {
                feishu: {
                  type: 'feishu',
                  appId: 'cli_test',
                  appSecret: 'sec_test',
                  eventMode: 'websocket',
                },
              },
              bridge: { enabled: true, stateDir: validStateDir },
            },
            callback: resolveResult,
          });
        },
      );
      expect(recoveredResult).toEqual({ ok: true });
      expect(startListeningSpy).toHaveBeenCalledWith('feishu');
    } finally {
      await handlers.get('session_shutdown')?.(
        {},
        { cwd, ui: { notify: vi.fn(), setStatus: vi.fn() } },
      );
      consoleErrSpy.mockRestore();
      startListeningSpy.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
