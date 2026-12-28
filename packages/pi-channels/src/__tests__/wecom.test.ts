import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createWeComAdapter } from '../adapters/wecom.js';

type Listener = (...args: any[]) => void;

const mock = vi.hoisted(() => {
  const clients: FakeWSClient[] = [];

  class FakeWSClient {
    readonly options: Record<string, unknown>;
    readonly listeners = new Map<string, Set<Listener>>();
    readonly sent: Array<{ chatid: string; body: unknown }> = [];
    readonly streamReplies: Array<{
      frame: unknown;
      streamId: string;
      content: string;
      finish?: boolean;
    }> = [];
    connected = false;
    authError: Error | undefined;
    connectCount = 0;
    disconnectCount = 0;

    constructor(options: Record<string, unknown>) {
      this.options = options;
      clients.push(this);
    }

    get isConnected(): boolean {
      return this.connected;
    }

    on(event: string, listener: Listener): this {
      const listeners = this.listeners.get(event) ?? new Set<Listener>();
      listeners.add(listener);
      this.listeners.set(event, listeners);
      return this;
    }

    off(event: string, listener: Listener): this {
      this.listeners.get(event)?.delete(listener);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of this.listeners.get(event) ?? []) listener(...args);
    }

    connect(): this {
      this.connectCount += 1;
      this.connected = true;
      queueMicrotask(() => {
        if (this.authError) this.emit('error', this.authError);
        else this.emit('authenticated');
      });
      return this;
    }

    disconnect(): void {
      this.disconnectCount += 1;
      this.connected = false;
    }

    async sendMessage(chatid: string, body: unknown): Promise<unknown> {
      this.sent.push({ chatid, body });
      return { headers: {}, body: {} };
    }

    async replyStream(
      frame: unknown,
      streamId: string,
      content: string,
      finish?: boolean,
    ): Promise<unknown> {
      this.streamReplies.push({
        frame,
        streamId,
        content,
        ...(finish !== undefined ? { finish } : {}),
      });
      return { headers: {}, body: {} };
    }
  }

  return { clients, FakeWSClient };
});

vi.mock('@wecom/aibot-node-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@wecom/aibot-node-sdk')>()),
  WSClient: mock.FakeWSClient,
}));

describe('WeCom adapter', () => {
  beforeEach(async () => {
    mock.clients.length = 0;
    const dir = await mkdtemp(join(tmpdir(), 'pi-channels-wecom-'));
    vi.stubEnv('PI_AGENT_HOME', dir);
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    });
  });

  function openAdapter(...args: Parameters<typeof createWeComAdapter>) {
    const adapter = createWeComAdapter(...args);
    onTestFinished(() => adapter.stop?.());
    return adapter;
  }

  test('sends markdown messages through the WeCom bot WebSocket client', async () => {
    const adapter = openAdapter({
      type: 'wecom',
      botId: 'bot_x',
      secret: 'secret',
    });

    await adapter.send?.({
      adapter: 'wecom',
      recipient: 'wr_group',
      text: 'hello',
      source: 'unit',
    });

    expect(mock.clients).toHaveLength(1);
    expect(mock.clients[0]!.options).toMatchObject({
      botId: 'bot_x',
      secret: 'secret',
      requestTimeout: 15_000,
    });
    expect(mock.clients[0]!.connectCount).toBe(1);
    expect(mock.clients[0]!.sent).toEqual([
      {
        chatid: 'wr_group',
        body: {
          msgtype: 'markdown',
          markdown: { content: '[unit]\nhello' },
        },
      },
    ]);
  });

  test('starts a long connection listener and emits incoming text messages', async () => {
    const adapter = openAdapter({
      type: 'wecom',
      botId: 'bot_x',
      secret: 'secret',
    });
    const incoming: unknown[] = [];

    await adapter.start?.((message) => {
      incoming.push(message);
    });

    mock.clients[0]!.emit('message.text', {
      headers: { req_id: 'req_x' },
      body: {
        msgid: 'msg_x',
        aibotid: 'bot_x',
        chatid: 'wr_group',
        chattype: 'group',
        from: { userid: 'zhangsan' },
        msgtype: 'text',
        text: { content: '帮我看一下' },
      },
    });

    expect(incoming).toEqual([
      {
        adapter: 'wecom',
        sender: 'wr_group:zhangsan',
        text: '帮我看一下',
        metadata: expect.objectContaining({
          messageId: 'msg_x',
          replyToMessageId: 'msg_x',
          botId: 'bot_x',
          chatId: 'wr_group',
          groupId: 'wr_group',
          chatType: 'group',
          senderId: 'zhangsan',
          wecomReplyFrame: {
            headers: { req_id: 'req_x' },
          },
        }),
      },
    ]);
  });

  test('replies to incoming messages through the callback frame', async () => {
    const adapter = openAdapter({
      type: 'wecom',
      botId: 'bot_x',
      secret: 'secret',
    });
    await adapter.send?.({
      adapter: 'wecom',
      recipient: 'wr_group:zhangsan',
      text: '收到',
      metadata: {
        replyToMessageId: 'msg_x',
        wecomReplyFrame: {
          headers: { req_id: 'req_x' },
        },
      },
    });

    expect(mock.clients[0]!.sent).toEqual([]);
    expect(mock.clients[0]!.streamReplies).toEqual([
      {
        frame: { headers: { req_id: 'req_x' } },
        streamId: 'amaster-msg_x',
        content: '收到',
        finish: true,
      },
    ]);
  });

  test('can keep a WeCom stream open for processing acknowledgements', async () => {
    const adapter = openAdapter({
      type: 'wecom',
      botId: 'bot_x',
      secret: 'secret',
    });
    await adapter.send?.({
      adapter: 'wecom',
      recipient: 'wr_group:zhangsan',
      text: '收到，正在处理...',
      metadata: {
        replyToMessageId: 'msg_x',
        wecomReplyFinish: false,
        wecomReplyFrame: {
          headers: { req_id: 'req_x' },
        },
      },
    });

    expect(mock.clients[0]!.streamReplies).toEqual([
      {
        frame: { headers: { req_id: 'req_x' } },
        streamId: 'amaster-msg_x',
        content: '收到，正在处理...',
        finish: false,
      },
    ]);
  });

  test('reports when another WeCom long connection kicks this one offline', async () => {
    const log = vi.fn();
    const adapter = openAdapter(
      {
        type: 'wecom',
        botId: 'bot_x',
        secret: 'secret',
      },
      { log },
    );

    await adapter.start?.(() => undefined);
    mock.clients[0]!.emit('event.disconnected_event', {
      headers: { req_id: 'req_x' },
      body: {
        msgtype: 'event',
        event: { eventtype: 'disconnected_event' },
      },
    });

    expect(log).toHaveBeenCalledWith(
      'wecom-server-disconnected',
      {
        error: '企业微信长连接已被新的机器人连接顶下线，请停止其他同 Bot ID 的连接后重新连接。',
      },
      'ERROR',
    );
  });

  test('honors allowed chat and sender filters', async () => {
    const adapter = openAdapter({
      type: 'wecom',
      botId: 'bot_x',
      secret: 'secret',
      allowedChatIds: ['wr_allowed'],
      allowedSenderIds: ['lisi'],
    });
    const incoming: unknown[] = [];

    await adapter.start?.((message) => {
      incoming.push(message);
    });

    mock.clients[0]!.emit('message.text', {
      headers: {},
      body: {
        msgid: 'wrong_chat',
        aibotid: 'bot_x',
        chatid: 'wr_blocked',
        chattype: 'group',
        from: { userid: 'lisi' },
        msgtype: 'text',
        text: { content: 'blocked' },
      },
    });
    mock.clients[0]!.emit('message.text', {
      headers: {},
      body: {
        msgid: 'wrong_sender',
        aibotid: 'bot_x',
        chatid: 'wr_allowed',
        chattype: 'group',
        from: { userid: 'zhangsan' },
        msgtype: 'text',
        text: { content: 'blocked' },
      },
    });
    mock.clients[0]!.emit('message.text', {
      headers: {},
      body: {
        msgid: 'ok',
        aibotid: 'bot_x',
        chatid: 'wr_allowed',
        chattype: 'group',
        from: { userid: 'lisi' },
        msgtype: 'text',
        text: { content: 'allowed' },
      },
    });

    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({ text: 'allowed' });
  });

  test('can be configured as outgoing-only', async () => {
    const adapter = openAdapter({
      type: 'wecom',
      botId: 'bot_x',
      secret: 'secret',
      eventMode: 'off',
    });

    expect(adapter.direction).toBe('outgoing');
    await adapter.start?.(() => undefined);
    expect(mock.clients[0]!.connectCount).toBe(0);
  });

  test('does not send after cancellation during authentication', async () => {
    const adapter = openAdapter({ type: 'wecom', botId: 'bot_x', secret: 'secret' });
    const controller = new AbortController();
    const pending = adapter.send?.(
      { adapter: 'wecom', recipient: 'room', text: 'hello' },
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(mock.clients[0]!.sent).toHaveLength(0);
  });

  test('explains invalid bot credentials with the intelligent bot setup hint', async () => {
    const adapter = openAdapter({
      type: 'wecom',
      botId: 'bot_x',
      secret: 'wrong',
    });
    const { WSAuthFailureError } = await import('@wecom/aibot-node-sdk');
    mock.clients[0]!.authError = Object.assign(new WSAuthFailureError(1), {
      message: 'Authentication failed: invalid bot_id or secret (code: 853000)',
    });

    await expect(
      adapter.send?.({ adapter: 'wecom', recipient: 'wr_group', text: 'hello' }),
    ).rejects.toThrow('企业微信智能机器人认证失败');
  });
});

async function wecomSessions() {
  const { registerFeature } = await import('../roam.js');
  const dir = await mkdtemp(join(tmpdir(), 'pi-channels-wecom-'));
  vi.stubEnv('PI_AGENT_HOME', dir);
  vi.stubEnv('PI_CODING_AGENT_DIR', dir);
  vi.stubEnv('PI_CHANNELS_DISABLE_SESSION_AUTOSTART', '');
  mock.clients.length = 0;
  const ctx = { cwd: dir, ui: { notify: vi.fn(), setStatus: vi.fn() } };
  const boot = async (sessionId: string) => {
    const hooks = new Map<string, (event: object, ctx: unknown) => Promise<void>>();
    const events = new Map<string, (raw: unknown) => void>();
    if (sessionId === 'CLI') {
      const { default: cli } = await import('../index.js');
      cli({
        on: hooks.set.bind(hooks),
        registerTool: vi.fn(),
        registerCommand: vi.fn(),
        events: { on: events.set.bind(events) },
      } as never);
    } else
      registerFeature({
        sessionId,
        listen: hooks.set.bind(hooks),
        tool: vi.fn(),
        command: vi.fn(),
        events: { on: events.set.bind(events) },
      } as never);
    await hooks.get('session_start')!({}, ctx);
    const stop = () => {
      stops.delete(stop);
      return hooks.get('session_shutdown')!({}, ctx);
    };
    stops.add(stop);
    return { events, stop };
  };
  const stops = new Set<() => Promise<void>>();
  onTestFinished(async () => {
    for (const stop of stops) await stop();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(
    join(dir, 'settings.json'),
    JSON.stringify({
      'pi-channels': {
        bridge: { enabled: true },
        adapters: { wx: { type: 'wecom', botId: 'fixture', secret: 'fixture' } },
      },
    }),
  );
  return boot;
}

describe('WeCom session ownership', () => {
  test.each([
    'Work',
    'CLI',
  ])('%s cannot displace an existing Work WeCom connection', async (second) => {
    const boot = await wecomSessions();
    const first = await boot('first');
    await boot(second);
    expect(mock.clients.map((c) => c.connectCount)).toEqual([1, 0]);
    await first.stop();
    await boot(second);
    expect(mock.clients[2]?.connectCount).toBe(1);
  });

  test('runtime replacement stops the CLI socket and lets Work acquire the bot', async () => {
    const boot = await wecomSessions();
    const { events } = await boot('CLI');
    // Delivery is queued until the adapter lookup completes.
    const delivery = new Promise((callback) => {
      events.get('channel:send')!({ adapter: 'wx', recipient: 'room', text: 'queued', callback });
    });
    const ok = await new Promise<boolean>((callback) => {
      events.get('channel:register')!({ name: 'wx', adapter: { direction: 'outgoing' }, callback });
    });
    expect(ok).toBe(true);
    await expect(delivery).resolves.toMatchObject({ ok: false });
    expect(mock.clients[0]?.connectCount).toBe(1);
    await boot('Work');
    expect(mock.clients[1]?.connectCount).toBe(1);
    expect(mock.clients[0]?.connected).toBe(false);
  });

  test.each([
    'kick',
    'reconnect',
    'auth',
  ])('releases the bot after terminal SDK %s, preserving it during retries', async (reason) => {
    const { WSAuthFailureError, WSReconnectExhaustedError } = await import('@wecom/aibot-node-sdk');
    const boot = await wecomSessions();
    vi.useFakeTimers();
    await boot('CLI');
    const owner = mock.clients[0]!;
    owner.connected = false;
    owner.emit('disconnected', 'offline');
    owner.emit('reconnecting', 1);
    await boot('standby');
    expect(mock.clients[1]?.connectCount).toBe(0);
    if (reason === 'kick') owner.emit('event.disconnected_event');
    else
      owner.emit(
        'error',
        reason === 'auth' ? new WSAuthFailureError(1) : new WSReconnectExhaustedError(1),
      );
    await boot('next');
    expect(mock.clients[2]?.connectCount).toBe(1);
    expect(owner.disconnectCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mock.clients.map((client) => client.connectCount)).toEqual([1, 0, 1]);
  });

  test('a second listener gets its own retries after the first exhausts its budget', async () => {
    const boot = await wecomSessions();
    vi.useFakeTimers();
    const { events } = await boot('CLI');
    await new Promise((callback) =>
      events.get('channel:ensure-listening')!({
        adapter: 'other',
        config: { adapters: { other: { type: 'wecom', botId: 'other', secret: 'fixture' } } },
        callback,
      }),
    );
    for (const delay of [1000, 3000, 10000]) {
      mock.clients[0]!.emit('event.disconnected_event');
      await vi.advanceTimersByTimeAsync(delay);
    }
    mock.clients[0]!.emit('event.disconnected_event');
    mock.clients[1]!.emit('event.disconnected_event');
    await vi.advanceTimersByTimeAsync(1000);
    expect(mock.clients.map((client) => client.connectCount)).toEqual([4, 2]);
  });

  test('Work can take over when CLI exhausts its reconnect attempts', async () => {
    const boot = await wecomSessions();
    vi.useFakeTimers();
    await boot('CLI');
    for (const delay of [1000, 3000, 10000]) {
      mock.clients.at(-1)!.emit('event.disconnected_event');
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(mock.clients.map((client) => client.connectCount)).toEqual([4]);
    mock.clients.at(-1)!.emit('event.disconnected_event');
    await boot('Work');
    expect(mock.clients[1]?.connectCount).toBe(1);
  });
});
