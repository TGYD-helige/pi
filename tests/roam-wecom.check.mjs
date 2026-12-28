// After building pi-channels, run node --test tests/roam-wecom.check.mjs.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const fromChannels = createRequire(
  new URL('../packages/pi-channels/package.json', import.meta.url),
);
const { WebSocketServer } = createRequire(fromChannels.resolve('@wecom/aibot-node-sdk'))('ws');

test('a WeCom bot can move to another Pi session after replacement and terminal disconnect', {
  timeout: 45000,
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pi-channels-handoff-'));
  for (const key of Object.keys(process.env)) {
    if (/^(PI_|WECOM_|FEISHU_|DINGTALK_|LARK_)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, { HOME: home, PI_AGENT_HOME: home, PI_CODING_AGENT_DIR: home });
  const { createAgentSession, createEventBus, DefaultResourceLoader, SessionManager } =
    await import(
      '../packages/pi-channels/node_modules/@earendil-works/pi-coding-agent/dist/index.js'
    );
  const { default: channels } = await import('../packages/pi-channels/dist/index.js');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const sockets = [];
  const subscriptions = [];
  const messages = [];
  server.on('connection', (socket) => {
    sockets.push(socket);
    socket.on('message', (bytes) => {
      const { cmd, headers, body } = JSON.parse(bytes);
      if (cmd === 'aibot_subscribe') {
        subscriptions.push(body.bot_id);
        // Drop the first reauthentication response without emitting an SDK error.
        if (body.bot_id === 'handoff' && subscriptions.filter(id => id === 'handoff').length === 2) return;
        server.emit('subscribed:' + body.bot_id);
      }
      if (body?.markdown) messages.push(body.markdown.content);
      socket.send(JSON.stringify({ headers, errcode: 0, errmsg: 'ok' }));
    });
  });
  const wsUrl = 'ws://127.0.0.1:' + server.address().port;
  const config = {
    adapters: {
      wx: { type: 'wecom', botId: 'fixture', secret: 'local', wsUrl, maxReconnectAttempts: 0 },
    },
    bridge: { enabled: true, persistSessions: false },
  };
  await writeFile(join(home, 'settings.json'), JSON.stringify({ 'pi-channels': config }));
  const sessions = [];
  t.after(async () => {
    for (const session of sessions) {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'exit' });
      session.dispose();
    }
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  async function boot() {
    const eventBus = createEventBus();
    const resourceLoader = new DefaultResourceLoader({
      cwd: home,
      agentDir: home,
      noExtensions: true,
      extensionFactories: [channels],
      eventBus,
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: home,
      agentDir: home,
      resourceLoader,
      sessionManager: SessionManager.inMemory(home),
    });
    sessions.push(session);
    await session.bindExtensions({});
    return eventBus;
  }
  const owner = await boot();
  const file = join(home, 'settings.json');
  async function capture(id) {
    const received = new Promise((callback) =>
      owner.emit('channel:capture', { adapter: 'wx', timeoutMs: 2000, callback }),
    );
    sockets[0].send(JSON.stringify({
      cmd: 'aibot_msg_callback',
      headers: { req_id: id },
      body: {
        msgid: id, aibotid: 'fixture', chattype: 'single', from: { userid: 'sender' },
        msgtype: 'text', text: { content: id },
      },
    }));
    assert.equal((await received).ok, true);
    return readFile(file, 'utf8');
  }
  const settings = await readFile(file, 'utf8');
  assert.equal(await capture('no-route'), settings);
  const routes = { ops: { adapter: 'wx', recipient: '' } };
  await writeFile(file, JSON.stringify({ 'pi-channels': { ...config, routes }, other: 1 }));
  const saved = JSON.parse(await capture('fill-route'));
  assert.equal(saved['pi-channels'].routes.ops.recipient, 'sender');
  assert.equal(saved.other, 1);
  // Losing the lock disconnects an idle client. The CLI must acquire it again without a send.
  const locks = join(home, 'roam', 'pi-channels');
  const [lock] = await readdir(locks);
  const reconnect = once(server, 'connection', { signal: AbortSignal.timeout(12000) });
  await rmdir(join(locks, lock));
  const [replacementSocket] = await reconnect;
  await once(replacementSocket, 'message', { signal: AbortSignal.timeout(3000) });
  sockets.shift();
  subscriptions.shift();
  assert.equal(sockets.length, 1);
  const standby = await boot();
  const listen = (adapter, config) =>
    new Promise((callback) =>
      standby.emit('channel:ensure-listening', { adapter, config, callback }),
    );
  const status = (bus) => new Promise((callback) => bus.emit('channel:status', { callback }));
  assert.equal((await listen('wx')).ok, false, 'standby reported a connection it did not own');
  assert.equal((await listen('wx', config)).ok, false);
  assert.equal((await status(standby)).errors.length, 1);
  assert.equal(sockets.length, 1, 'standby displaced an active connection');
  const closed = once(sockets[0], 'close', { signal: AbortSignal.timeout(3000) });
  const queued = new Promise((callback) =>
    owner.emit('channel:send', { adapter: 'wx', recipient: 'room', text: 'queued', callback }),
  );
  const [accepted] = await Promise.all([
    new Promise((resolve) =>
      owner.emit('channel:register', {
        name: 'wx',
        adapter: { direction: 'outgoing', send: async () => ({ ok: true }) },
        callback: resolve,
      }),
    ),
    closed,
  ]);
  assert.equal(accepted, true);
  assert.equal((await queued).ok, false);
  assert.deepEqual(messages, []);
  assert.deepEqual(await listen('wx', config), { ok: true });
  const recovered = await status(standby);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.adapterStates.wx.state, 'connected');
  assert.deepEqual(recovered.errors, []);
  assert.equal(sockets.length, 2, 'replacement retained the bot lock');

  // Retry another listener on the same session without displacing its WeCom connection.
  const occupied = createServer().listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const port = occupied.address().port;
  const feishu = {
    type: 'feishu',
    appId: 'id',
    appSecret: 'fixture',
    encryptKey: 'fixture',
    eventMode: 'http',
    incoming: { port },
  };
  const bind = () => listen('feishu', { adapters: { feishu } });
  try {
    assert.equal((await bind()).ok, false);
    assert.equal((await bind()).ok, false, 'a failed bind was mistaken for an open port');
    assert.equal((await status(standby)).adapterStates.wx.state, 'connected');
  } finally {
    await new Promise((resolve) => occupied.close(resolve));
  }
  assert.deepEqual(await listen('feishu'), { ok: true });
  const probe = connect(port, '127.0.0.1');
  await once(probe, 'connect');
  probe.destroy();
  await once(probe, 'close');
  assert.equal((await status(standby)).ok, true);

  const kicked = once(sockets[1], 'close', { signal: AbortSignal.timeout(3000) });
  const kick = (socket) => socket.send(
    JSON.stringify({
      cmd: 'aibot_event_callback',
      headers: { req_id: 'kick' },
      body: { msgid: 'kick', msgtype: 'event', event: { eventtype: 'disconnected_event' } },
    }),
  );
  kick(sockets[1]);
  await kicked;
  const reconnecting = await boot();
  assert.equal(sockets.length, 3, 'disconnected owner retained the bot lock');
  const exhausted = once(sockets[2], 'close', { signal: AbortSignal.timeout(3000) });
  sockets[2].close();
  await exhausted;
  // The server's close event can precede the client's terminal SDK callback.
  const deadline = AbortSignal.timeout(3000);
  for (;;) {
    deadline.throwIfAborted();
    if ((await status(reconnecting)).adapterStates.wx.state === 'error') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await boot();
  assert.equal(sockets.length, 4, 'SDK exhausted its retries but kept the bot lock');
  assert.deepEqual(subscriptions, Array(4).fill('fixture'));

  const register = (adapter) =>
    new Promise((callback) => owner.emit('channel:register', { name: 'race', adapter, callback }));
  const connecting = Promise.withResolvers();
  await register({
    direction: 'incoming',
    start: () => connecting.promise,
    stop: async () => connecting.resolve(),
  });
  const release = Promise.withResolvers();
  const closing = Promise.withResolvers();
  assert.equal(
    await register({
      direction: 'incoming',
      stop: () => {
        closing.resolve();
        return release.promise;
      },
    }),
    true,
    'pending connection prevented replacement',
  );
  const replacement = Promise.withResolvers();
  let started = false;
  owner.emit('channel:remove', {
    name: 'race',
    callback(removed) {
      assert.equal(removed, true);
      replacement.resolve(
        register({
          direction: 'incoming',
          async start() {
            started = true;
          },
        }),
      );
    },
  });
  await closing.promise;
  assert.equal(started, false);
  release.resolve();
  assert.equal(await replacement.promise, true);
  assert.equal(started, true);

  // Same-name connection handoff through the actual CLI event bus.
  const retiring = Promise.withResolvers();
  await register({ direction: 'outgoing', stop: () => retiring.promise });
  const ensure = (botId) =>
    new Promise((callback) =>
      owner.emit('channel:ensure-listening', {
        adapter: 'race',
        config: { adapters: { race: { type: 'wecom', botId, secret: 'local', wsUrl } } },
        callback,
      }),
    );
  const winner = ensure('handoff');
  const loser = ensure('other');
  retiring.resolve();
  assert.equal((await loser).ok, false);
  assert.equal((await winner).ok, true);
  assert.deepEqual(subscriptions, [...Array(4).fill('fixture'), 'handoff']);
  const resumed = once(server, 'subscribed:handoff', { signal: AbortSignal.timeout(24000) });
  kick(sockets.at(-1));
  await resumed;
  assert.deepEqual(subscriptions.slice(4), ['handoff', 'handoff', 'handoff']);

  let nested;
  owner.emit('channel:register', {
    name: 'shutdown',
    adapter: {
      direction: 'outgoing',
      async stop() {
        nested = await new Promise((callback) =>
          owner.emit('channel:register', {
            name: 'unexpected',
            adapter: { direction: 'incoming', async start() {} },
            callback,
          }),
        );
      },
    },
  });
  const stopped = Promise.withResolvers();
  const calls = [];
  await register({
    direction: 'outgoing',
    stop: () => {
      calls.push('stop');
      return stopped.promise;
    },
  });
  const pending = register({ direction: 'incoming', start: async () => calls.push('start') });
  const shutdown = sessions[0].extensionRunner.emit({ type: 'session_shutdown', reason: 'exit' });
  await new Promise((resolve) => setImmediate(resolve));
  stopped.resolve();
  await shutdown;
  assert.equal(await pending, false);
  assert.equal(nested, false);
  assert.deepEqual(calls, ['stop']);
});


test('stopping during WeCom authentication releases the pending start', { timeout: 5000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'pi-channels-auth-'));
  Object.assign(process.env, { HOME: home, PI_AGENT_HOME: home, PI_CODING_AGENT_DIR: home });
  const { createWeComAdapter } = await import('../packages/pi-channels/dist/adapters/wecom/adapter.js');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const adapter = createWeComAdapter({
    type: 'wecom', botId: 'auth', secret: 'local', wsUrl: 'ws://127.0.0.1:' + server.address().port,
  });
  t.after(async () => {
    await adapter.stop();
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  const start = adapter.start(() => {});
  const [socket] = await once(server, 'connection');
  await once(socket, 'message');
  await adapter.stop();
  await assert.rejects(start, /stopped/i);
});
