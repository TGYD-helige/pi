import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect as connectSocket, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createBrowserAdapter } from '../adapter.js';
import { DevToolsClient } from '../index.js';
import { BrowserAcquisitionError, type ManagedBrowser } from '../session-backend.js';
import * as connectionModule from '../session-connection.js';
import { BrowserSessionError } from '../session-control.js';
import { serveBrowserSession } from '../session-server.js';
import { createWorkerRecordCallbacks } from '../session-worker.js';

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  return { ...actual, connect: vi.fn(actual.connect) };
});

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function markerTools(alive: () => boolean = () => true) {
  let nonce = '';
  return async (name: string, args: Record<string, unknown>) => {
    if (name === 'new_page')
      return { content: [{ type: 'text', text: `2: ${args.url} [selected]` }] };
    if (name === 'evaluate_script')
      nonce ||= /__piBrowserRetention = "([a-f0-9]+)"/.exec(String(args.function))?.[1] ?? '';
    const text =
      name === 'take_snapshot'
        ? alive()
          ? `uid=1_0 StaticText "Pi live browser marker: ${nonce}"`
          : `uid=1_0 RootWebArea url="about:blank#pi-retained-session-${nonce}"`
        : `\`\`\`json\n${alive()}\n\`\`\``;
    return { content: [{ type: 'text', text }] };
  };
}

describe('browser session startup', () => {
  it('publishes a reachable control port when the first allocation is blocked', async () => {
    const token = randomBytes(32).toString('hex');
    const probe = vi.mocked(connectSocket).mockImplementationOnce(() => {
      const socket = new Socket();
      queueMicrotask(() => socket.emit('error', new Error('ECONNREFUSED')));
      return socket;
    });
    vi.spyOn(DevToolsClient.prototype, 'connect').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    let session: Awaited<ReturnType<typeof serveBrowserSession>> | undefined;
    try {
      session = await serveBrowserSession(
        { session: { enabled: true, key: 'control-port', retentionMs: 30_000 } },
        token,
      );
      expect(probe).toHaveBeenCalledTimes(2);
      const response = await fetch(`http://127.0.0.1:${session.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'attach', owner: randomBytes(32).toString('hex') }),
      });
      expect(response.status).toBe(200);
    } finally {
      await session?.stop();
      probe.mockReset();
      vi.restoreAllMocks();
    }
  });
});

describe('browser session tool recovery', () => {
  it('refreshes a retained marker page ID after MCP replacement', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    let nonce = '';
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    vi.spyOn(DevToolsClient.prototype, 'connect').mockImplementation(async () => {
      state.mockReturnValue('ready');
    });
    vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    const removeMarker = vi
      .spyOn(DevToolsClient.prototype, 'removeSessionMarker')
      .mockResolvedValue();
    const call = vi
      .spyOn(DevToolsClient.prototype, 'callTool')
      .mockImplementation(async (name, args) => {
        if (name === 'new_page')
          return { content: [{ type: 'text', text: '2: about:blank [selected]' }] };
        if (name === 'evaluate_script') {
          nonce ||= /__piBrowserRetention = "([a-f0-9]+)"/.exec(String(args.function))?.[1] ?? '';
          return { content: [{ type: 'text', text: '```json\ntrue\n```' }] };
        }
        if (name === 'take_snapshot')
          return { content: [{ type: 'text', text: `Pi live browser marker: ${nonce}` }] };
        return { content: [{ type: 'text', text: `9: about:blank#pi-retained-session-${nonce}` }] };
      });
    const server = await serveBrowserSession(
      {
        sessionMode: 'existing',
        autoConnect: true,
        session: { enabled: true, key: 'marker-recovery', retentionMs: 30000 },
      },
      token,
      {
        adapter: {
          ownership: 'external',
          async acquire() {
            return {
              id: 'same-browser',
              connection: { sessionMode: 'existing', autoConnect: true },
            };
          },
          async reconnect() {
            return { wsEndpoint: 'ws://127.0.0.1:1' };
          },
          async release() {},
        },
      },
    );
    const request = async (action: string, data: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ owner, action, ...data }),
        signal: AbortSignal.timeout(1000),
      });
      return response.json();
    };
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      await request('retain');
      expect(nonce).toMatch(/^[a-f0-9]{48}$/);
      vi.spyOn(DevToolsClient.prototype, 'ensureReady').mockRejectedValueOnce(
        new BrowserSessionError('The browser connection is unavailable.'),
      );
      expect(await request('call', { name: 'click', args: { uid: 'old_uid' } })).toMatchObject({
        error: 'The browser tool call was not sent. The browser connection is unavailable.',
      });
      state.mockReturnValue('stalled');
      expect(await request('call', { name: 'click', args: { uid: 'old_uid' } })).toMatchObject({
        error: expect.stringMatching(
          /^The browser tool call was not sent\..*call browser_list_pages, then browser_take_snapshot and inspect the actual state before continuing\.$/,
        ),
      });
      expect(call).toHaveBeenLastCalledWith(
        'evaluate_script',
        {
          pageId: 9,
          function: `() => globalThis.__piBrowserRetention === ${JSON.stringify(nonce)}`,
        },
        expect.any(AbortSignal),
      );
      expect(call.mock.calls.some(([name]) => name === 'click')).toBe(false);
      await server.stop();
      expect(removeMarker).toHaveBeenCalledWith(9, nonce, expect.any(AbortSignal));
    } finally {
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it.each([
    'unsupported',
    'rejected',
    'deadline',
  ] as const)('fences stalled tools without retrying unsafe recovery: %s', async (scenario) => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const entered = deferred();
    const pending = deferred();
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout;
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 10_000 ? deadline.signal : timeout(ms),
    );
    const connect = vi.spyOn(DevToolsClient.prototype, 'connect').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    const call = vi.spyOn(DevToolsClient.prototype, 'callTool').mockResolvedValue({ content: [] });
    const binding = { id: 'original', connection: { wsEndpoint: 'ws://127.0.0.1:1' } };
    const reconnect = vi.fn(async () => {
      entered.resolve();
      if (scenario === 'deadline') await pending.promise;
      else throw new Error('private provider response');
      return binding.connection;
    });
    const server = await serveBrowserSession(
      { session: { enabled: true, key: 'recovery-fence', retentionMs: 1000 } },
      token,
      {
        adapter: {
          async acquire() {
            return binding;
          },
          ...(scenario === 'unsupported' ? {} : { reconnect }),
          async release() {},
        },
      },
    );
    const request = async (action: string, data: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ owner, action, ...data }),
        signal: AbortSignal.timeout(1000),
      });
      return response.json();
    };
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      state.mockReturnValue('stalled');
      const connectsBefore = connect.mock.calls.length;
      const callsBefore = call.mock.calls.length;
      const recovering = request('call', { name: 'click', args: { uid: 'old_uid' } });
      if (scenario === 'deadline') {
        await entered.promise;
        deadline.abort(new DOMException('Recovery deadline exceeded', 'TimeoutError'));
      }
      expect(await recovering).toMatchObject({
        error: expect.stringMatching(
          /^The browser tool call was not sent\..*The previous action may have completed/,
        ),
      });
      for (const name of ['evaluate_script', 'list_pages'])
        expect(await request('call', { name, args: {} })).toMatchObject({
          error: expect.stringContaining('stalled'),
        });
      expect(reconnect).toHaveBeenCalledTimes(scenario === 'unsupported' ? 0 : 1);
      pending.resolve();
      await server.stop();
      expect(connect).toHaveBeenCalledTimes(connectsBefore);
      expect(call).toHaveBeenCalledTimes(callsBefore);
    } finally {
      pending.resolve();
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it('replaces a stalled external MCP subprocess connect-before-close while keeping the old CDP connection open', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const events: string[] = [];
    let tunnelIndex = 0;
    const tunnels: Array<{ alive: boolean; connected: boolean; close: ReturnType<typeof vi.fn> }> =
      [];
    vi.spyOn(connectionModule, 'createBrowserConnection').mockImplementation(async (cfg) => {
      const id = ++tunnelIndex;
      const tunnel = {
        wsEndpoint: `ws://127.0.0.1:${10_000 + id}/tunnel`,
        remoteEndpoint: cfg.wsEndpoint ?? 'ws://127.0.0.1:9222/devtools/browser/same',
        alive: true,
        connected: true,
        close: vi.fn(async () => {
          events.push(`tunnel-${id}:close`);
          tunnel.alive = false;
          tunnel.connected = false;
        }),
      };
      tunnels.push(tunnel);
      events.push(`tunnel-${id}:create`);
      return tunnel;
    });
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    vi.spyOn(DevToolsClient.prototype, 'ensureReady').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'connect').mockImplementation(async () => {
      events.push(`client:connect:tunnels=${tunnels.length}`);
      state.mockReturnValue('ready');
    });
    vi.spyOn(DevToolsClient.prototype, 'close').mockImplementation(async () => {
      events.push('client:close');
    });
    const call = vi.spyOn(DevToolsClient.prototype, 'callTool').mockImplementation(async (name) => {
      events.push(`tool:${name}`);
      if (name === 'list_pages')
        return { content: [{ type: 'text', text: '1: https://example.test' }] };
      if (name === 'take_snapshot') return { content: [{ type: 'text', text: 'uid=1_1 button' }] };
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const server = await serveBrowserSession(
      {
        sessionMode: 'existing',
        wsEndpoint: 'wss://cdp.example.test/browser/same',
        session: {
          enabled: true,
          key: 'external-connect-before-close',
          retentionMs: 30_000,
          reconnectExistingEndpoint: true,
        },
      },
      token,
    );
    const request = async (action: string, data: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ owner, action, ...data }),
        signal: AbortSignal.timeout(2000),
      });
      return response.json();
    };
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      events.length = 0;

      state.mockReturnValue('stalled');
      expect(
        await request('call', { name: 'click', args: { pageId: 1, uid: '1_1' } }),
      ).toMatchObject({
        error: expect.stringMatching(
          /^The browser tool call was not sent\..*call browser_list_pages, then browser_take_snapshot/,
        ),
      });
      expect(call.mock.calls.some(([name]) => name === 'click')).toBe(false);
      // Replacement connection, MCP connect, and list_pages must complete before closing tunnel-1.
      const createIdx = events.indexOf('tunnel-2:create');
      const connectIdx = events.indexOf('client:connect:tunnels=2');
      const listIdx = events.indexOf('tool:list_pages');
      const closeOldIdx = events.indexOf('tunnel-1:close');
      const closeOldClientIdx = events.indexOf('client:close');
      expect(createIdx).toBeGreaterThanOrEqual(0);
      expect(connectIdx).toBeGreaterThan(createIdx);
      expect(listIdx).toBeGreaterThan(connectIdx);
      expect(closeOldIdx).toBeGreaterThan(listIdx);
      expect(closeOldClientIdx).toBeGreaterThan(listIdx);

      // Post-recovery guards require fresh list_pages and take_snapshot before using UIDs.
      expect(
        await request('call', { name: 'click', args: { pageId: 1, uid: '1_1' } }),
      ).toMatchObject({ code: 'stale_page_state' });
      expect(await request('call', { name: 'list_pages', args: {} })).toMatchObject({
        result: { content: [{ type: 'text', text: '1: https://example.test' }] },
      });
      expect(
        await request('call', { name: 'click', args: { pageId: 1, uid: '1_1' } }),
      ).toMatchObject({ code: 'stale_page_state' });
      expect(await request('call', { name: 'take_snapshot', args: { pageId: 1 } })).toMatchObject({
        result: { content: [{ type: 'text', text: 'uid=1_1 button' }] },
      });
      expect(
        await request('call', { name: 'click', args: { pageId: 1, uid: '1_1' } }),
      ).toMatchObject({ result: { content: [{ type: 'text', text: 'ok' }] } });
    } finally {
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it('refuses automatic external recovery when the original connection is not connected or browserUrl changed instance', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    let tunnelCount = 0;
    const firstTunnel = {
      wsEndpoint: 'ws://127.0.0.1:10101/tunnel',
      remoteEndpoint: 'ws://127.0.0.1:9222/devtools/browser/instance-1',
      alive: true,
      connected: false,
      close: vi.fn(async () => {
        firstTunnel.alive = false;
        firstTunnel.connected = false;
      }),
    };
    const secondTunnel = {
      wsEndpoint: 'ws://127.0.0.1:10102/tunnel',
      remoteEndpoint: 'ws://127.0.0.1:9222/devtools/browser/instance-2',
      alive: true,
      connected: true,
      close: vi.fn(async () => {
        secondTunnel.alive = false;
        secondTunnel.connected = false;
      }),
    };
    const createConn = vi
      .spyOn(connectionModule, 'createBrowserConnection')
      .mockImplementation(async () => (++tunnelCount === 1 ? firstTunnel : secondTunnel));
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    vi.spyOn(DevToolsClient.prototype, 'ensureReady').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'connect').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: '1: https://example.test' }],
    });
    const server = await serveBrowserSession(
      {
        sessionMode: 'existing',
        browserUrl: 'http://127.0.0.1:9222',
        session: { enabled: true, key: 'external-identity-guard', retentionMs: 30_000 },
      },
      token,
    );
    const request = async (action: string, data: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ owner, action, ...data }),
        signal: AbortSignal.timeout(2000),
      });
      return response.json();
    };
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      state.mockReturnValue('stalled');
      // Case 1: disconnected without marker -> refused without dialing a replacement tunnel.
      expect(await request('call', { name: 'list_pages', args: {} })).toMatchObject({
        code: 'reconnect_exhausted',
      });
      expect(createConn).toHaveBeenCalledTimes(1);

      // Case 2: connected, but /json/version now reports a different browser instance -> refused & closed.
      firstTunnel.connected = true;
      expect(await request('call', { name: 'list_pages', args: {} })).toMatchObject({
        code: 'reconnect_exhausted',
      });
      expect(createConn).toHaveBeenCalledTimes(2);
      expect(secondTunnel.close).toHaveBeenCalledTimes(1);
    } finally {
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it('allows release without localParkingMs to bypass blocked queues and stop a stalled external worker', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const blocked = deferred();
    const entered = deferred();
    vi.spyOn(connectionModule, 'createBrowserConnection').mockResolvedValue({
      wsEndpoint: 'ws://127.0.0.1:10201/tunnel',
      remoteEndpoint: 'wss://cdp.example.test/browser/1',
      alive: true,
      connected: true,
      close: vi.fn(async () => {}),
    });
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    vi.spyOn(DevToolsClient.prototype, 'ensureReady').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'connect').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    let callCount = 0;
    vi.spyOn(DevToolsClient.prototype, 'callTool').mockImplementation(
      async (_name, _args, signal) => {
        if (++callCount === 1)
          return { content: [{ type: 'text', text: '1: https://example.test' }] };
        entered.resolve();
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
          void blocked.promise.then(resolve);
        });
        throw new DOMException('Aborted', 'AbortError');
      },
    );
    const onStop = vi.fn();
    const server = await serveBrowserSession(
      {
        sessionMode: 'existing',
        wsEndpoint: 'wss://cdp.example.test/browser/1',
        session: { enabled: true, key: 'stalled-release', retentionMs: 30_000 },
      },
      token,
      { onStop },
    );
    const request = async (action: string, data: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ owner, action, ...data }),
        signal: AbortSignal.timeout(2000),
      });
      return response.json();
    };
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      const hungCall = request('call', { name: 'take_screenshot', args: {} }).catch(
        () => undefined,
      );
      await entered.promise;
      state.mockReturnValue('stalled');

      expect(await request('release')).toEqual({ result: { state: 'released' } });
      expect(onStop).toHaveBeenCalledWith('closed');
      await hungCall;
    } finally {
      blocked.resolve();
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it('rolls back failed connect-before-close replacement and lets release clean up the original connection', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    let tunnelCount = 0;
    const tunnels: Array<{
      wsEndpoint: string;
      remoteEndpoint: string;
      alive: boolean;
      connected: boolean;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    vi.spyOn(connectionModule, 'createBrowserConnection').mockImplementation(async () => {
      const id = ++tunnelCount;
      const tunnel = {
        wsEndpoint: `ws://127.0.0.1:${10_300 + id}/tunnel`,
        remoteEndpoint: 'wss://cdp.example.test/browser/same',
        alive: true,
        connected: true,
        close: vi.fn(async () => {
          tunnel.alive = false;
          tunnel.connected = false;
        }),
      };
      tunnels.push(tunnel);
      return tunnel;
    });
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    vi.spyOn(DevToolsClient.prototype, 'ensureReady').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'connect').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    let listCalls = 0;
    vi.spyOn(DevToolsClient.prototype, 'callTool').mockImplementation(async () => {
      if (++listCalls === 1)
        return { content: [{ type: 'text', text: '1: https://example.test' }] };
      return { isError: true, content: [{ type: 'text', text: 'probe failed' }] };
    });
    const onStop = vi.fn();
    const server = await serveBrowserSession(
      {
        sessionMode: 'existing',
        wsEndpoint: 'wss://cdp.example.test/browser/same',
        session: {
          enabled: true,
          key: 'connect-before-close-rollback',
          retentionMs: 30_000,
          reconnectExistingEndpoint: true,
        },
      },
      token,
      { onStop },
    );
    const request = async (action: string, data: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ owner, action, ...data }),
        signal: AbortSignal.timeout(2000),
      });
      return response.json();
    };
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      state.mockReturnValue('stalled');

      expect(await request('call', { name: 'list_pages', args: {} })).toMatchObject({
        code: 'reconnect_exhausted',
      });
      // Failed replacement tunnel is closed; original tunnel remains until explicit release.
      expect(tunnels).toHaveLength(2);
      expect(tunnels[1]!.close).toHaveBeenCalledTimes(1);
      expect(tunnels[0]!.close).not.toHaveBeenCalled();

      // Calling release after recoveryFailed stops the worker and closes the original tunnel.
      expect(await request('release')).toEqual({ result: { state: 'released' } });
      expect(tunnels[0]!.close).toHaveBeenCalledTimes(1);
      expect(onStop).toHaveBeenCalledWith('closed');
    } finally {
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it('tracks slow old-client close during connect-before-close without tripping recoverySignal and drains it on stop()', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout;
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 10_000 ? deadline.signal : timeout(ms),
    );
    const oldCloseStarted = deferred();
    const finishOldClose = deferred();
    let tunnelCount = 0;
    vi.spyOn(connectionModule, 'createBrowserConnection').mockImplementation(async () => {
      const id = ++tunnelCount;
      const tunnel = {
        wsEndpoint: `ws://127.0.0.1:${10_400 + id}/tunnel`,
        remoteEndpoint: 'wss://cdp.example.test/browser/same',
        alive: true,
        connected: true,
        close: vi.fn(async () => {
          tunnel.alive = false;
          tunnel.connected = false;
          if (id === 1) {
            oldCloseStarted.resolve();
            await finishOldClose.promise;
          }
        }),
      };
      return tunnel;
    });
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    vi.spyOn(DevToolsClient.prototype, 'ensureReady').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'connect').mockImplementation(async () => {
      state.mockReturnValue('ready');
    });
    vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: '1: https://example.test' }],
    });
    const server = await serveBrowserSession(
      {
        sessionMode: 'existing',
        wsEndpoint: 'wss://cdp.example.test/browser/same',
        session: {
          enabled: true,
          key: 'slow-old-close-drain',
          retentionMs: 30_000,
          reconnectExistingEndpoint: true,
        },
      },
      token,
    );
    const request = async (action: string, data: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ owner, action, ...data }),
        signal: AbortSignal.timeout(2000),
      });
      return response.json();
    };
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      state.mockReturnValue('stalled');

      const recovering = request('call', { name: 'click', args: { pageId: 1, uid: '1_1' } });
      await oldCloseStarted.promise;
      // Aborting the 10s recoverySignal while old close is still running must not fail recovery.
      deadline.abort(new DOMException('Recovery deadline exceeded', 'TimeoutError'));

      // Concurrent stop() must wait for the pending old cleanup before resolving.
      let stopped = false;
      const stopping = server.stop('closed').then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stopped).toBe(false);

      finishOldClose.resolve();
      await stopping;
      expect(stopped).toBe(true);
      await recovering.catch(() => undefined);
    } finally {
      finishOldClose.resolve();
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it('returns session_cleanup_partial when release stops a stalled external session with an unremovable marker', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    vi.spyOn(DevToolsClient.prototype, 'ensureReady').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'connect').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    vi.spyOn(DevToolsClient.prototype, 'callTool').mockImplementation(markerTools());
    const onStop = vi.fn();
    const server = await serveBrowserSession(
      {
        sessionMode: 'existing',
        autoConnect: true,
        session: { enabled: true, key: 'stalled-marker-release', retentionMs: 30_000 },
      },
      token,
      { onStop },
    );
    const request = async (action: string, data: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ owner, action, ...data }),
        signal: AbortSignal.timeout(2000),
      });
      return response.json();
    };
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      await request('retain');
      state.mockReturnValue('stalled');

      expect(await request('release')).toMatchObject({ code: 'session_cleanup_partial' });
      expect(onStop).toHaveBeenCalledWith('cleanup-failed', {
        markerRemoved: false,
        transportClosed: true,
        providerReleased: true,
      });
    } finally {
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it.each([
    'discovery',
    'verification',
  ] as const)('rejects unmarked direct browserUrl recovery if the original tunnel drops during %s', async (phase) => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    let tunnelCount = 0;
    const firstTunnel = {
      wsEndpoint: 'ws://127.0.0.1:10501/tunnel',
      remoteEndpoint: 'ws://127.0.0.1:9222/devtools/browser/same',
      alive: true,
      connected: true,
      close: vi.fn(async () => {
        firstTunnel.alive = false;
        firstTunnel.connected = false;
      }),
    };
    const secondTunnel = {
      wsEndpoint: 'ws://127.0.0.1:10502/tunnel',
      remoteEndpoint: 'ws://127.0.0.1:9222/devtools/browser/same',
      alive: true,
      connected: true,
      close: vi.fn(async () => {
        secondTunnel.alive = false;
        secondTunnel.connected = false;
      }),
    };
    vi.spyOn(connectionModule, 'createBrowserConnection').mockImplementation(async () => {
      if (++tunnelCount === 1) return firstTunnel;
      if (phase === 'discovery') {
        firstTunnel.alive = false;
        firstTunnel.connected = false;
      }
      return secondTunnel;
    });
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    vi.spyOn(DevToolsClient.prototype, 'ensureReady').mockResolvedValue();
    const connect = vi.spyOn(DevToolsClient.prototype, 'connect').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    let listCalls = 0;
    vi.spyOn(DevToolsClient.prototype, 'callTool').mockImplementation(async () => {
      if (++listCalls === 2 && phase === 'verification') {
        firstTunnel.alive = false;
        firstTunnel.connected = false;
      }
      return { content: [{ type: 'text', text: '1: https://example.test' }] };
    });
    const server = await serveBrowserSession(
      {
        sessionMode: 'existing',
        browserUrl: 'http://127.0.0.1:9222',
        session: { enabled: true, key: `browser-url-drop-${phase}`, retentionMs: 30_000 },
      },
      token,
    );
    const request = async (action: string, data: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ owner, action, ...data }),
        signal: AbortSignal.timeout(2000),
      });
      return response.json();
    };
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      const connectsBeforeRecovery = connect.mock.calls.length;
      state.mockReturnValue('stalled');

      expect(await request('call', { name: 'list_pages', args: {} })).toMatchObject({
        code: 'reconnect_exhausted',
      });
      expect(secondTunnel.close).toHaveBeenCalledTimes(1);
      if (phase === 'discovery') {
        // Rejected before MCP dials the replacement tunnel.
        expect(connect).toHaveBeenCalledTimes(connectsBeforeRecovery);
      }
    } finally {
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it('preserves custom external adapter reconnect when signed URL query parameters rotate', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    let tunnelCount = 0;
    vi.spyOn(connectionModule, 'createBrowserConnection').mockImplementation(async (cfg) => {
      const id = ++tunnelCount;
      const tunnel = {
        wsEndpoint: `ws://127.0.0.1:${10_600 + id}/tunnel`,
        remoteEndpoint: cfg.wsEndpoint!,
        alive: true,
        connected: true,
        close: vi.fn(async () => {
          tunnel.alive = false;
          tunnel.connected = false;
        }),
      };
      return tunnel;
    });
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    vi.spyOn(DevToolsClient.prototype, 'ensureReady').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'connect').mockImplementation(async () => {
      state.mockReturnValue('ready');
    });
    vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: '1: https://example.test' }],
    });
    const server = await serveBrowserSession(
      {
        sessionMode: 'existing',
        session: { enabled: true, key: 'custom-external-ticket', retentionMs: 30_000 },
      },
      token,
      {
        adapter: {
          ownership: 'external',
          async acquire() {
            return {
              id: 'same-browser',
              connection: { wsEndpoint: 'wss://cdp.example.test/browser/1?ticket=old' },
            };
          },
          async reconnect() {
            return { wsEndpoint: 'wss://cdp.example.test/browser/1?ticket=fresh' };
          },
          async release() {},
        },
      },
    );
    const request = async (action: string, data: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ owner, action, ...data }),
        signal: AbortSignal.timeout(2000),
      });
      return response.json();
    };
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      state.mockReturnValue('stalled');

      expect(
        await request('call', { name: 'click', args: { pageId: 1, uid: '1_1' } }),
      ).toMatchObject({
        error: expect.stringMatching(
          /^The browser tool call was not sent\..*call browser_list_pages, then browser_take_snapshot/,
        ),
      });
      expect(await request('call', { name: 'list_pages', args: {} })).toMatchObject({
        result: { content: [{ type: 'text', text: '1: https://example.test' }] },
      });
    } finally {
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it.each([
    'rejects',
    'hangs',
  ] as const)('keeps managed.connection unchanged and closes replacement when onAcquire %s during recovery', async (mode) => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout;
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 10_000 ? deadline.signal : timeout(ms),
    );
    const onAcquireEntered = deferred();
    const neverSettles = deferred();
    let tunnelCount = 0;
    const tunnels: Array<{
      wsEndpoint: string;
      remoteEndpoint: string;
      alive: boolean;
      connected: boolean;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    vi.spyOn(connectionModule, 'createBrowserConnection').mockImplementation(async (cfg) => {
      const id = ++tunnelCount;
      const tunnel = {
        wsEndpoint: `ws://127.0.0.1:${10_700 + id}/tunnel`,
        remoteEndpoint: cfg.wsEndpoint!,
        alive: true,
        connected: true,
        close: vi.fn(async () => {
          tunnel.alive = false;
          tunnel.connected = false;
        }),
      };
      tunnels.push(tunnel);
      return tunnel;
    });
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    vi.spyOn(DevToolsClient.prototype, 'ensureReady').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'connect').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: '1: https://example.test' }],
    });
    const released: ManagedBrowser[] = [];
    let acquireCalls = 0;
    const server = await serveBrowserSession(
      {
        sessionMode: 'existing',
        session: { enabled: true, key: `on-acquire-${mode}`, retentionMs: 30_000 },
      },
      token,
      {
        adapter: {
          ownership: 'adapter',
          async acquire() {
            return {
              id: 'same-browser',
              connection: { wsEndpoint: 'wss://cdp.example.test/browser/1?ticket=original' },
            };
          },
          async reconnect() {
            return { wsEndpoint: 'wss://cdp.example.test/browser/1?ticket=replacement' };
          },
          async release(browser) {
            released.push(structuredClone(browser));
          },
        },
        async onAcquire() {
          if (++acquireCalls === 1) return;
          onAcquireEntered.resolve();
          if (mode === 'rejects') throw new Error('disk full');
          await neverSettles.promise;
        },
      },
    );
    const request = async (action: string, data: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ owner, action, ...data }),
        signal: AbortSignal.timeout(2000),
      });
      return response.json();
    };
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      state.mockReturnValue('stalled');

      const recovering = request('call', { name: 'list_pages', args: {} });
      if (mode === 'hangs') {
        await onAcquireEntered.promise;
        deadline.abort(new DOMException('Recovery deadline exceeded', 'TimeoutError'));
      }
      expect(await recovering).toMatchObject({ code: 'reconnect_exhausted' });
      expect(tunnels).toHaveLength(2);
      expect(tunnels[1]!.close).toHaveBeenCalledTimes(1);

      // Managed cloud sessions are not terminated by release; explicit stop releases the original binding.
      expect(await request('release')).toMatchObject({
        result: { ownership: 'adapter', toolState: 'failed' },
      });
      expect(released).toHaveLength(0);
      await server.stop();
      expect(released).toHaveLength(1);
      expect(released[0]!.connection).toEqual({
        wsEndpoint: 'wss://cdp.example.test/browser/1?ticket=original',
      });
    } finally {
      neverSettles.resolve();
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it('rejects recovery if the replacement tunnel dies before publication and enforces directExternal on SDK-supplied built-in adapters', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    let tunnelCount = 0;
    const tunnels: Array<{
      wsEndpoint: string;
      remoteEndpoint: string;
      alive: boolean;
      connected: boolean;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    vi.spyOn(connectionModule, 'createBrowserConnection').mockImplementation(async () => {
      const id = ++tunnelCount;
      const tunnel = {
        wsEndpoint: `ws://127.0.0.1:${10_800 + id}/tunnel`,
        remoteEndpoint: 'ws://127.0.0.1:9222/devtools/browser/same',
        alive: true,
        connected: true,
        close: vi.fn(async () => {
          tunnel.alive = false;
          tunnel.connected = false;
        }),
      };
      tunnels.push(tunnel);
      return tunnel;
    });
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    vi.spyOn(DevToolsClient.prototype, 'ensureReady').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'connect').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    vi.spyOn(DevToolsClient.prototype, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: '1: https://example.test' }],
    });
    const config = {
      sessionMode: 'existing' as const,
      browserUrl: 'http://127.0.0.1:9222',
      session: { enabled: true as const, key: 'sdk-direct-replacement-drop', retentionMs: 30_000 },
    };
    const builtInAdapter = await createBrowserAdapter(config);
    let acquireCalls = 0;
    const server = await serveBrowserSession(config, token, {
      adapter: builtInAdapter,
      async onAcquire() {
        if (++acquireCalls === 2) {
          tunnels[1]!.alive = false;
          tunnels[1]!.connected = false;
        }
      },
    });
    const request = async (action: string, data: object = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ owner, action, ...data }),
        signal: AbortSignal.timeout(2000),
      });
      return response.json();
    };
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      state.mockReturnValue('stalled');

      expect(await request('call', { name: 'list_pages', args: {} })).toMatchObject({
        code: 'reconnect_exhausted',
      });
      expect(tunnels).toHaveLength(2);
      expect(tunnels[1]!.close).toHaveBeenCalledTimes(1);
      expect(tunnels[0]!.close).not.toHaveBeenCalled();
    } finally {
      await server.stop();
      vi.restoreAllMocks();
    }
  });

  it('bounds worker record drain on stuck writes, preserves late handles in cleanup-failed, and fences startup writes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-browser-use-worker-'));
    const recordPath = join(dir, 'session.json');
    const record = { token: 'a'.repeat(64), configHash: 'hash' };
    try {
      // 1. Late onAcquire after cleanup-failed preserves managed handle without clearing ended.
      const callbacks = createWorkerRecordCallbacks(recordPath, record);
      await callbacks.onStop('cleanup-failed', {
        markerRemoved: true,
        transportClosed: true,
        providerReleased: false,
      });
      await callbacks.onAcquire({
        id: 'late-handle',
        connection: { wsEndpoint: 'ws://127.0.0.1:1' },
      });
      await callbacks.markReady(12345);
      const saved = JSON.parse(
        await import('node:fs/promises').then((fs) => fs.readFile(recordPath, 'utf8')),
      );
      expect(saved).toMatchObject({
        ended: 'cleanup-failed',
        managed: { id: 'late-handle' },
      });
      expect(saved.port).toBeUndefined();

      // 2. Closed record is not recreated by late onAcquire or markStartupFailed.
      const closedCallbacks = createWorkerRecordCallbacks(recordPath, {
        token: 'b'.repeat(64),
        configHash: 'hash',
      });
      await closedCallbacks.onStop('closed');
      await closedCallbacks.onAcquire({ id: 'revive', connection: {} });
      await closedCallbacks.markStartupFailed();
      await expect(
        import('node:fs/promises').then((fs) => fs.readFile(recordPath, 'utf8')),
      ).rejects.toMatchObject({ code: 'ENOENT' });

      // 3. Stuck onAcquire write bounds onStop drain so shutdown rejects instead of hanging forever,
      //    and still applies the terminal cleanup once the slow write eventually settles.
      await writeFile(recordPath, JSON.stringify({ token: 'c'.repeat(64), configHash: 'hash' }));
      const writeStarted = deferred();
      const stuck = deferred();
      const stuckCallbacks = createWorkerRecordCallbacks(
        recordPath,
        { token: 'c'.repeat(64), configHash: 'hash' },
        async () => {
          writeStarted.resolve();
          return stuck.promise;
        },
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const acquiring = stuckCallbacks.onAcquire({ id: 'stuck', connection: {} });
        await writeStarted.promise;
        const stopping = stuckCallbacks.onStop('closed').catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(5001);
        expect(await stopping).toBeInstanceOf(Error);
        stuck.resolve();
        await acquiring;
        await vi.waitFor(async () => {
          await expect(
            import('node:fs/promises').then((fs) => fs.readFile(recordPath, 'utf8')),
          ).rejects.toMatchObject({ code: 'ENOENT' });
        });
      } finally {
        stuck.resolve();
        vi.useRealTimers();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('browser session shutdown', () => {
  it.each([
    { reason: 'expired', cleanup: 'success' },
    { reason: 'closed', cleanup: 'success' },
    { reason: 'lost', cleanup: 'skip' },
    { reason: 'expired', cleanup: 'error' },
    { reason: 'expired', cleanup: 'pending' },
    { reason: 'expired', cleanup: 'disconnected' },
  ] as const)('cleans only its external-browser marker: $reason / $cleanup', async ({
    reason,
    cleanup,
  }) => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const markerClosing = deferred();
    const markerClosed = deferred();
    vi.spyOn(DevToolsClient.prototype, 'ensureReady').mockResolvedValue();
    const connect = vi.spyOn(DevToolsClient.prototype, 'connect').mockResolvedValue();
    const close = vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    const state = vi.spyOn(DevToolsClient.prototype, 'getState').mockReturnValue('ready');
    const removeMarker = vi
      .spyOn(DevToolsClient.prototype, 'removeSessionMarker')
      .mockImplementation(async () => {
        markerClosing.resolve();
        if (cleanup === 'pending') await markerClosed.promise;
        if (cleanup === 'error') throw new Error('marker cleanup failed');
      });
    vi.spyOn(DevToolsClient.prototype, 'callTool').mockImplementation(markerTools());
    const onStop = vi.fn();
    const server = await serveBrowserSession(
      {
        sessionMode: 'existing',
        autoConnect: true,
        session: { enabled: true, key: 'external-marker', retentionMs: 30_000 },
      },
      token,
      { onStop },
    );
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      expect((await request('retain')).status).toBe(200);
      if (cleanup === 'disconnected') state.mockReturnValue('disconnected');
      if (cleanup === 'pending') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const stopping = server.stop(reason);
      if (cleanup === 'pending') {
        await markerClosing.promise;
        await vi.advanceTimersByTimeAsync(5001);
      }
      await stopping;
      expect(removeMarker.mock.calls).toEqual(
        cleanup === 'skip' || cleanup === 'disconnected'
          ? []
          : [[2, expect.stringMatching(/^[a-f0-9]{48}$/), expect.any(AbortSignal)]],
      );
      if (['error', 'pending', 'disconnected'].includes(cleanup))
        expect(onStop).toHaveBeenCalledWith('cleanup-failed', {
          markerRemoved: false,
          transportClosed: true,
          providerReleased: true,
        });
      else expect(onStop).toHaveBeenCalledWith(reason);
      expect(connect).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalled();
    } finally {
      markerClosed.resolve();
      await server.stop();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it.each([
    { completion: 'resolve', cleanup: 'resolve' },
    { completion: 'reject', cleanup: 'resolve' },
    { completion: 'resolve', cleanup: 'pending' },
    { completion: 'reject', cleanup: 'client-reject' },
    { completion: 'reject', cleanup: 'tunnel-reject' },
  ] as const)('cleans up shutdown candidate: $completion / $cleanup', async ({
    completion,
    cleanup: cleanupMode,
  }) => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const { promise: started, resolve: entered } = deferred();
    const pending = deferred();
    const cleanup = deferred();
    const cleaning = deferred();
    const createConnection = connectionModule.createBrowserConnection;
    const tunnels: Awaited<ReturnType<typeof createConnection>>[] = [];
    vi.spyOn(connectionModule, 'createBrowserConnection').mockImplementation(async (...args) => {
      const tunnel = await createConnection(...args);
      if (cleanupMode === 'tunnel-reject') {
        const closeTunnel = tunnel.close;
        tunnel.close = async () => {
          await closeTunnel();
          throw new Error('tunnel cleanup failed');
        };
      }
      tunnels.push(tunnel);
      return tunnel;
    });
    const connect = vi.spyOn(DevToolsClient.prototype, 'connect').mockResolvedValue();
    const close = vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    const callTool = vi
      .spyOn(DevToolsClient.prototype, 'callTool')
      .mockResolvedValue({ content: [] });
    const onStop = vi.fn();
    const server = await serveBrowserSession(
      {
        wsEndpoint: 'ws://127.0.0.1:1',
        sessionMode: 'existing',
        session: { enabled: true, key: 'shutdown-candidate', retentionMs: 1000 },
      },
      token,
      { onStop },
    );
    let candidate: DevToolsClient | undefined;
    connect.mockImplementationOnce(function (this: DevToolsClient) {
      candidate = this;
      entered();
      return pending.promise;
    });
    close.mockImplementation(async function (this: DevToolsClient) {
      if (this === candidate) {
        cleaning.resolve();
        await cleanup.promise;
      }
    });
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    let stopped = false;
    try {
      await request('attach');
      const call = request('call', { name: 'list_pages', args: {} });
      await started;
      if (cleanupMode === 'pending') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const shutdown = server.stop('lost').then(() => {
        stopped = true;
      });
      // Drain immediate cleanup so an early shutdown deterministically becomes visible.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      if (completion === 'resolve') pending.resolve();
      else pending.reject(new Error('late connect failure'));
      await cleaning.promise;
      expect(stopped).toBe(false);
      expect(onStop).not.toHaveBeenCalled();
      if (cleanupMode === 'pending') await vi.advanceTimersByTimeAsync(15_001);
      else if (cleanupMode === 'client-reject') cleanup.reject(new Error('client cleanup failed'));
      else cleanup.resolve();
      await shutdown;
      expect(tunnels[0]!.alive).toBe(false);
      cleanup.resolve();
      expect((await call).status).toBe(409);
      expect(callTool).not.toHaveBeenCalled();
      expect(tunnels).toHaveLength(1);
      expect(tunnels[0]!.alive).toBe(false);
      expect(close.mock.contexts).toContain(candidate);
      if (cleanupMode === 'resolve') expect(onStop).toHaveBeenCalledWith('lost');
      else
        expect(onStop).toHaveBeenCalledWith(
          'cleanup-failed',
          expect.objectContaining({ providerReleased: true }),
        );
    } finally {
      pending.resolve();
      cleanup.resolve();
      await server.stop();
      for (const tunnel of tunnels) await tunnel.close().catch(() => {});
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
  it.each([
    'close',
    'connect',
  ] as const)('closes failed replacement tunnels before retrying after %s fails', async (failure) => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const createConnection = connectionModule.createBrowserConnection;
    const tunnels: Awaited<ReturnType<typeof createConnection>>[] = [];
    const factory = vi
      .spyOn(connectionModule, 'createBrowserConnection')
      .mockImplementation(async (...args) => {
        const tunnel = await createConnection(...args);
        tunnels.push(tunnel);
        return tunnel;
      });
    const connect = vi.spyOn(DevToolsClient.prototype, 'connect').mockResolvedValue();
    const close = vi.spyOn(DevToolsClient.prototype, 'close').mockResolvedValue();
    const call = vi.spyOn(DevToolsClient.prototype, 'callTool').mockResolvedValue({ content: [] });
    const server = await serveBrowserSession(
      {
        wsEndpoint: 'ws://127.0.0.1:1',
        sessionMode: 'existing',
        session: { enabled: true, key: 'replacement', retentionMs: 1000 },
      },
      token,
    );
    if (failure === 'close')
      close
        .mockRejectedValueOnce(new Error('close failed'))
        .mockRejectedValueOnce(new Error('close failed again'));
    else
      connect
        .mockRejectedValueOnce(new Error('connect failed'))
        .mockRejectedValueOnce(new Error('connect failed again'));
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    try {
      await request('attach');
      for (let attempt = 0; attempt < 2; attempt++) {
        expect((await request('call', { name: 'list_pages', args: {} })).status).toBe(409);
        expect(tunnels.every((tunnel) => !tunnel.alive)).toBe(true);
      }
      expect((await request('call', { name: 'list_pages', args: {} })).status).toBe(200);
      await server.stop();
      expect(tunnels).toHaveLength(3);
      expect(tunnels.every((tunnel) => !tunnel.alive)).toBe(true);
    } finally {
      await server.stop();
      for (const tunnel of tunnels) await tunnel.close();
      factory.mockRestore();
      connect.mockRestore();
      close.mockRestore();
      call.mockRestore();
    }
  });
  it('ends a detached local session when marker DOM disappears even if its URL remains', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    let alive = true;
    const outcomes: string[] = [];
    const call = vi
      .spyOn(DevToolsClient.prototype, 'callTool')
      .mockImplementation(markerTools(() => alive));
    const server = await serveBrowserSession(
      {
        headless: true,
        sessionMode: 'isolated',
        session: { enabled: true, key: 'local-lost', retentionMs: 30000 },
      },
      token,
      {
        onStop: async (reason) => {
          outcomes.push(reason);
        },
      },
    );
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      expect((await request('retain')).status).toBe(200);
      await request('detach');
      alive = false;
      await vi.waitFor(() => expect(outcomes).toEqual(['lost']), { timeout: 2500 });
    } finally {
      await server.stop();
      call.mockRestore();
    }
  });

  it('reports reattachment and expired retention accurately before the sweep', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const call = vi.spyOn(DevToolsClient.prototype, 'callTool').mockImplementation(markerTools());
    const server = await serveBrowserSession(
      {
        headless: true,
        sessionMode: 'isolated',
        session: { enabled: true, key: 'local-status', retentionMs: 30000 },
      },
      token,
    );
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    let now: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      const retained = (await (await request('retain')).json()) as {
        result: { expiresAt: string };
      };
      await request('detach');
      const callsBeforeStatus = call.mock.calls.length;
      expect(await (await request('status', { owner: undefined })).json()).toMatchObject({
        result: { state: 'retained', attached: false },
      });
      expect(call.mock.calls.length).toBe(callsBeforeStatus);
      expect(await (await request('attach')).json()).toMatchObject({ result: { resumed: true } });
      now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(retained.result.expiresAt) + 1);
      expect(await (await request('status')).json()).toMatchObject({
        result: { state: 'expired', expiresAt: retained.result.expiresAt, resumed: true },
      });
    } finally {
      now?.mockRestore();
      await server.stop();
      call.mockRestore();
    }
  });
  it.each([
    '9999999999999',
    Number.MAX_VALUE,
  ])('rejects malformed programmatic retention deadlines: %j', async (invalid) => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const rawCall = vi
      .spyOn(DevToolsClient.prototype, 'callTool')
      .mockResolvedValue({ content: [] });
    const server = await serveBrowserSession(
      { session: { enabled: true, key: 'invalid-retain', retentionMs: 1000 } },
      token,
      {
        adapter: {
          async acquire() {
            return { id: 'retain-instance', connection: { wsEndpoint: 'ws://127.0.0.1:1' } };
          },
          async retain() {
            const result = { expiresAt: Date.now() + 1000 };
            Object.assign(result, { expiresAt: invalid });
            return result;
          },
          async release() {},
        },
      },
    );
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    try {
      await request('attach');
      expect((await request('call', { name: 'list_pages', args: {} })).status).toBe(200);
      expect((await request('retain')).status).toBe(409);
    } finally {
      await server.stop();
      rawCall.mockRestore();
    }
  });

  it.each([
    { alive: 'false' },
    { alive: 1 },
    { alive: true, expiresAt: NaN },
    { alive: true, expiresAt: 'tomorrow' },
    { alive: true, expiresAt: Number.MAX_VALUE },
  ])('rejects malformed programmatic status before using the browser: %j', async (invalid) => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const rawCall = vi
      .spyOn(DevToolsClient.prototype, 'callTool')
      .mockResolvedValue({ content: [] });
    const server = await serveBrowserSession(
      { session: { enabled: true, key: 'invalid-status', retentionMs: 1000 } },
      token,
      {
        adapter: {
          async acquire() {
            return { id: 'status-instance', connection: { wsEndpoint: 'ws://127.0.0.1:1' } };
          },
          async describe() {
            const result = { alive: true };
            Object.assign(result, invalid);
            return result;
          },
          async release() {},
        },
      },
    );
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    try {
      await request('attach');
      expect((await request('call', { name: 'list_pages', args: {} })).status).toBe(409);
      expect(rawCall).not.toHaveBeenCalled();
    } finally {
      await server.stop();
      rawCall.mockRestore();
    }
  });

  it.each([
    'null',
    '{}',
    '{ acquire() {} }',
    '{ acquire() {}, release() {}, describe: true }',
  ])('rejects malformed adapter factories before exposing a browser: %s', async (returned) => {
    const directory = await mkdtemp(join(tmpdir(), 'pi-browser-use-invalid-adapter-'));
    const module = join(directory, 'adapter.mjs');
    try {
      await writeFile(
        module,
        `export function createBrowserLifecycleAdapter() { return ${returned}; }`,
      );
      await expect(
        serveBrowserSession(
          {
            session: {
              enabled: true,
              key: 'invalid-module',
              retentionMs: 1000,
              adapterModule: module,
            },
          },
          randomBytes(32).toString('hex'),
        ),
      ).rejects.toThrow('lifecycle adapter');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('unblocks the request queue when cancelled creation ignores its signal', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    let entered!: () => void;
    let complete!: (value: ManagedBrowser) => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const acquired = new Promise<ManagedBrowser>((resolve) => {
      complete = resolve;
    });
    const browser = { id: 'late-instance', connection: { wsEndpoint: 'ws://127.0.0.1:1' } };
    const released: string[] = [];
    const server = await serveBrowserSession(
      { session: { enabled: true, key: 'cancelled-acquire', retentionMs: 1000 } },
      token,
      {
        adapter: {
          acquire() {
            entered();
            return acquired;
          },
          async release(value) {
            released.push(value.id);
          },
        },
      },
    );
    const request = (action: string, args: object = {}, signal?: AbortSignal) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
        ...(signal ? { signal } : {}),
      });
    try {
      await request('attach');
      const controller = new AbortController();
      const call = request('call', { name: 'list_pages', args: {} }, controller.signal);
      const failed = call.catch(() => undefined);
      await started;
      controller.abort();
      await failed;
      expect((await request('status', {}, AbortSignal.timeout(1000))).status).toBe(200);
    } finally {
      complete(browser);
      await server.stop();
    }
    expect(released).toEqual([browser.id]);
  });

  it('bounds provider cleanup even when a programmatic adapter ignores cancellation', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const outcomes: string[] = [];
    let entered!: () => void;
    const releasing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const server = await serveBrowserSession(
      { session: { enabled: true, key: 'unresponsive-release', retentionMs: 1000 } },
      token,
      {
        adapter: {
          async acquire() {
            throw new BrowserAcquisitionError({ id: 'known-paid-instance', connection: {} });
          },
          release() {
            entered();
            return new Promise(() => {});
          },
        },
        async onStop(reason) {
          outcomes.push(reason);
        },
      },
    );
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      vi.useFakeTimers();
      const stopping = server.stop();
      await releasing;
      await vi.advanceTimersByTimeAsync(15_000);
      await stopping;
      expect(outcomes).toEqual(['cleanup-failed']);
    } finally {
      vi.useRealTimers();
      await server.stop();
    }
  });

  it('keeps an uncertain creation fence without releasing an invalid provider ID', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const release = vi.fn(async () => {});
    const onStop = vi.fn();
    let creates = 0;
    const server = await serveBrowserSession(
      { session: { enabled: true, key: 'invalid-adapter-id', retentionMs: 1000 } },
      token,
      {
        adapter: {
          async acquire() {
            creates++;
            return { id: '', connection: { wsEndpoint: 'ws://127.0.0.1:1' } };
          },
          release,
        },
        onStop,
      },
    );
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    try {
      await request('attach');
      for (let attempt = 0; attempt < 2; attempt++)
        expect((await request('call', { name: 'list_pages', args: {} })).status).toBe(409);
      await server.stop();
      expect(creates).toBe(1);
      expect(release).not.toHaveBeenCalled();
      expect(onStop).toHaveBeenCalledWith('cleanup-failed', {
        markerRemoved: true,
        transportClosed: true,
        providerReleased: false,
      });
    } finally {
      await server.stop();
    }
  });

  it.each([
    { connection: {} },
    { connection: { wsEndpoint: 'https://example.com' } },
    { connection: { wsEndpoint: 'ws://127.0.0.1:1' }, expiresAt: NaN },
    { connection: { wsEndpoint: 'ws://127.0.0.1:1' }, expiresAt: Number.MAX_VALUE },
  ])('rejects malformed programmatic connections without using local Chrome: %j', async (value) => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const browser = { id: 'known-programmatic-instance', ...value };
    const saved: string[] = [];
    const released: string[] = [];
    let creates = 0;
    const rawCall = vi
      .spyOn(DevToolsClient.prototype, 'callTool')
      .mockResolvedValue({ content: [] });
    const server = await serveBrowserSession(
      { session: { enabled: true, key: 'malformed-programmatic', retentionMs: 1000 } },
      token,
      {
        adapter: {
          async acquire() {
            creates++;
            return browser;
          },
          async release(value) {
            released.push(value.id);
          },
        },
        async onAcquire(value) {
          saved.push(value.id);
        },
      },
    );
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    try {
      await request('attach');
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await request('call', { name: 'list_pages', args: {} });
        expect(response.status).toBe(409);
        expect(await response.text()).not.toContain(browser.id);
      }
      expect(rawCall).not.toHaveBeenCalled();
      expect(creates).toBe(1);
      expect(saved).toEqual([browser.id]);
      const status = await request('status');
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({ result: { providerDeadlineKnown: false } });
      await server.stop();
      expect(released).toEqual([browser.id]);
    } finally {
      await server.stop();
      rawCall.mockRestore();
    }
  });

  it('uses only the managed connection when static settings point at another browser', async () => {
    let discoveries = 0;
    const provider = createServer((req, res) => {
      if (req.url === '/json/version') {
        discoveries++;
        res.writeHead(503).end();
      } else res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    const address = provider.address();
    if (!address || typeof address === 'string') throw Error('No provider address');
    const url = `http://127.0.0.1:${address.port}`;
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const server = await serveBrowserSession(
      {
        wsEndpoint: 'ws://127.0.0.1:1',
        session: {
          enabled: true,
          key: 'authoritative-binding',
          retentionMs: 1000,
          backend: { release: { url: `${url}/release` } },
        },
      },
      token,
      { browser: { id: 'instance-a', connection: { browserUrl: url } } },
    );
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    try {
      await request('attach');
      await request('call', { name: 'list_pages', args: {} });
      expect(discoveries).toBe(1);
    } finally {
      await server.stop();
      await new Promise<void>((resolve) => provider.close(() => resolve()));
    }
  });

  it('allows a new client to attach immediately after the previous client process dies', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    await once(child, 'spawn');
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const server = await serveBrowserSession(
      { session: { enabled: true, key: 'dead-owner', retentionMs: 15000 } },
      token,
    );
    const attach = (identity: string, pid: number) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'attach', owner: identity, pid }),
      });
    try {
      expect((await attach(owner, child.pid!)).status).toBe(200);
      const call = (identity: string, name: string) =>
        fetch(`http://127.0.0.1:${server.port}/`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({ action: 'call', owner: identity, name, args: { pageId: 1 } }),
        });
      expect((await call(owner, 'list_pages')).status).toBe(200);
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
      const successor = randomBytes(32).toString('hex');
      expect((await attach(successor, process.pid)).status).toBe(200);
      expect(await (await call(successor, 'take_snapshot')).json()).toMatchObject({
        code: 'stale_page_state',
      });
    } finally {
      child.kill();
      await server.stop();
    }
  });

  it('persists and releases a known handle after a malformed creation response without creating twice', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    const browser = { id: 'known-paid-session', connection: {} };
    const saved: string[] = [];
    const released: string[] = [];
    const outcomes: string[] = [];
    let creates = 0;
    const server = await serveBrowserSession(
      { session: { enabled: true, key: 'invalid-response', retentionMs: 1000 } },
      token,
      {
        adapter: {
          async acquire() {
            creates++;
            throw new BrowserAcquisitionError(browser);
          },
          async release(value) {
            released.push(value.id);
          },
        },
        async onAcquire(value) {
          saved.push(value.id);
        },
        async onStop(reason) {
          outcomes.push(reason);
        },
      },
    );
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    try {
      await request('attach');
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await request('call', { name: 'list_pages', args: {} });
        expect(response.status).toBe(409);
        expect(await response.text()).not.toContain(browser.id);
      }
      await request('detach');
      expect(creates).toBe(1);
      expect(saved).toEqual([browser.id]);
      expect(released).toEqual([browser.id]);
      expect(outcomes).toEqual(['closed']);
    } finally {
      await server.stop();
    }
  });

  it('aborts pending creation and releases a browser returned during shutdown', async () => {
    const token = randomBytes(32).toString('hex');
    const owner = randomBytes(32).toString('hex');
    let complete!: (browser: ManagedBrowser) => void;
    let entered!: () => void;
    let acquireSignal: AbortSignal | undefined;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<ManagedBrowser>((resolve) => {
      complete = resolve;
    });
    const released: string[] = [];
    const outcomes: string[] = [];
    const server = await serveBrowserSession(
      {
        headless: true,
        sessionMode: 'isolated',
        session: { enabled: true, key: 'shutdown-test', retentionMs: 1000 },
      },
      token,
      {
        adapter: {
          acquire(_config, signal) {
            acquireSignal = signal;
            entered();
            return pending;
          },
          async release(browser) {
            released.push(browser.id);
          },
        },
        async onStop(reason) {
          outcomes.push(reason);
        },
      },
    );
    const request = (action: string, args: object = {}) =>
      fetch(`http://127.0.0.1:${server.port}/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, owner, ...args }),
      });
    await request('attach');
    const call = request('call', { name: 'list_pages', args: {} });
    await started;
    const shutdown = server.stop('lost');
    const browser = {
      id: 'created-while-stopping',
      connection: { browserUrl: 'http://127.0.0.1:1' },
    };
    try {
      expect(acquireSignal?.aborted).toBe(true);
      complete(browser);
      await shutdown;
      await call;
      expect(released).toEqual(['created-while-stopping']);
      expect(outcomes).toEqual(['lost']);
    } finally {
      complete(browser);
      await call;
      await shutdown;
    }
  });
});
