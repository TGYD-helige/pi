// node tests/roam-channel-delivery.check.mjs <Roam SDK directory> <pi-channels.tgz>
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { withPackedPlugin } from './roam-local.mjs';

const require = createRequire(new URL('../packages/pi-channels/package.json', import.meta.url));
const { WebSocketServer } = createRequire(require.resolve('@wecom/aibot-node-sdk'))('ws');
const socketServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await once(socketServer, 'listening');
const unexpected = [];
const unrelated = createServer((request, response) => {
  unexpected.push(request.url);
  request.resume();
  response.end('{}');
});
unrelated.listen(0, '127.0.0.1');
await once(unrelated, 'listening');
const port = String(unrelated.address().port);
try {
  await withPackedPlugin(
    'pi-channels',
    async ({ api, agent, harness, ctx, provider, model }) => {
      const { fauxAssistantMessage, fauxText } = await api('src/api/v1/worker');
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
      using db = new DatabaseSync(join(agent, 'roam', 'pi-channels', 'sessions.sqlite'));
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
      assert.deepEqual(
        unexpected,
        [],
        'Generic port variables must not receive channel transcripts',
      );
      console.log(
        'Verified direct WeCom replies, local history and session API isolation with the packed Roam plugin',
      );
    },
    { PORT: port, DESKTOP_PORT: port },
  );
} finally {
  for (const socket of socketServer.clients) socket.terminate();
  await new Promise((resolve) => socketServer.close(resolve));
  await new Promise((resolve) => unrelated.close(resolve));
}
