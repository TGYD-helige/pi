// node tests/roam-channel-delivery.check.mjs <Roam SDK directory> <pi-channels.tgz>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const sdk = realpathSync(process.argv[2]);
const api = (path) => import(pathToFileURL(join(sdk, 'dist', path + '.js')).href);
const require = createRequire(new URL('../packages/pi-channels/package.json', import.meta.url));
const { WebSocketServer } = createRequire(require.resolve('@wecom/aibot-node-sdk'))('ws');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'pi-channels-delivery-')));
const agent = join(home, '.pi', 'agent');
const work = join(home, 'work');
const plugin = join(home, 'plugin');
for (const key of Object.keys(process.env)) {
  if (!['PATH', 'TMPDIR', 'LANG', 'TMP', 'TEMP', 'SystemRoot'].includes(key))
    delete process.env[key];
}
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  PI_AGENT_HOME: agent,
  PI_CODING_AGENT_DIR: agent,
});
const socketServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await once(socketServer, 'listening');
let server, harness, ctx, db;
try {
  for (const dir of [agent, work, plugin]) mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['-xzf', process.argv[3], '-C', plugin, '--strip-components=1']);
  await api('src/api/v1/testing-register');
  const { BACKGROUND_CONTEXT, until } = await api('src/api/v1/index');
  ctx = BACKGROUND_CONTEXT;
  const { ThisDevice } = await api('plugins/environments/contract');
  const { OneThing } = await api('src/api/v1/server');
  const { testServer, testHarness, TEST_MODEL_PROVIDER, ids, within } =
    await api('src/api/v1/testing');
  const { fauxAssistantMessage, fauxText } = await api('src/api/v1/worker');
  server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
  const machine = await server.host.root(
    async (c) =>
      until(
        (await c.get(OneThing, { kind: ThisDevice.name })).thing,
        (x) => x !== '',
        within('device', c),
      ),
    ctx,
  );
  harness = await testHarness(
    server,
    {
      plugins: [
        plugin,
        join(sdk, 'plugins/environments'),
        join(sdk, 'plugins/providers'),
        join(sdk, 'plugins/mentions'),
      ],
      location: { machine, folder: ids.folder(work) },
    },
    ctx,
  );
  const { SessionSettings } = await api('plugins/harness/contract.worker');
  const { provider, model } = await harness.host.root(
    async (c) => (await harness.host.registry(SessionSettings, c)).value.model,
    ctx,
  );
  writeFileSync(
    join(agent, 'settings.json'),
    JSON.stringify({
      'pi-channels': {
        adapters: {
          bot: {
            type: 'wecom',
            botId: 'fixture',
            secret: 'fixture',
            wsUrl: 'ws://127.0.0.1:' + socketServer.address().port,
          },
        },
        routes: { bot: { adapter: 'unrelated', recipient: 'elsewhere' } },
        bridge: { enabled: true, provider, model, persistSessions: true },
      },
    }),
  );
  const signal = AbortSignal.timeout(30000);
  socketServer.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const { cmd, headers, body } = JSON.parse(raw);
      const reply = body?.stream?.finish && body.stream.content;
      const rejected = reply === 'rejected reply';
      socket.send(
        JSON.stringify({
          headers,
          errcode: rejected ? 400 : 0,
          errmsg: rejected ? 'rejected' : 'ok',
        }),
      );
      if (cmd === 'aibot_subscribe') socketServer.emit('ready', socket);
      if (reply) socketServer.emit('reply', reply);
    });
  });
  const ready = once(socketServer, 'ready', { signal });
  await harness.restart(ctx);
  const [socket] = await ready;
  db = new DatabaseSync(join(agent, 'roam', 'pi-channels', 'sessions.sqlite'));
  for (const phase of ['rejected', 'accepted', 'locked', 'readback', 'saved']) {

    let history;
    harness.respond([
      (input) => {
        if (phase === 'locked') db.exec('BEGIN IMMEDIATE');
        history = JSON.stringify(input.messages);
        return fauxAssistantMessage([fauxText(phase + ' reply')]);
      },
    ]);
    const reply = once(socketServer, 'reply', { signal });
    socket.send(
      JSON.stringify({
        cmd: 'aibot_msg_callback',
        headers: { req_id: phase },
        body: {
          msgid: phase,
          aibotid: 'fixture',
          chattype: 'single',
          from: { userid: 'sender' },
          msgtype: 'text',
          text: { content: phase + ' message' },
        },
      }),
    );
    assert.deepEqual(await reply, [phase + ' reply']);
    if (phase === 'saved') {
      const row = db.prepare('SELECT messages FROM histories').get();
      assert.match(row.messages, /locked reply/);
    }
    assert.doesNotMatch(history, /rejected reply/);
    if (phase === 'locked') assert.match(history, /accepted reply/);
    if (phase === 'readback') {
      db.exec('ROLLBACK');
      assert.match(history, /locked reply/);
    }
  }
  console.log('Verified direct WeCom replies and delivered history with the packed Roam plugin');
} finally {
  try {
    db?.close();
    await harness?.close(ctx);
  } finally {
    await server?.close(ctx);
    for (const socket of socketServer.clients) socket.terminate();
    await new Promise((resolve) => socketServer.close(resolve));
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}
