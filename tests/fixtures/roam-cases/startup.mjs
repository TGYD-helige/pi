import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

export async function checkStartup({
  harness,
  ctx,
  home,
  source,
  settings,
  save,
  provider,
  model,
  fauxAssistantMessage,
  fauxText,
}) {
  const require = createRequire(join(source, 'pi-channels/package.json'));
  const { WebSocketServer } = createRequire(require.resolve('@wecom/aibot-node-sdk'))('ws');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const log = console.error;
  const notices = [];
  console.error = (...args) => {
    notices.push(String(args[0]));
    log(...args);
  };
  try {
    // Record only the test's own channel child, so we can crash Work independently of the worker.
    const pidFile = join(home, 'channel.pid');
    writeFileSync(
      join(home, 'bin/node'),
      `#!/bin/sh
if [ "$4" = pi-channels ]; then echo $$ > "$HOME/channel.pid"; fi
exec "${process.execPath}" "$@"
`,
      { mode: 0o700 },
    );
    const wsUrl = 'ws://127.0.0.1:' + server.address().port;
    settings['pi-channels'] = {
      adapters: { bot: { type: 'wecom', botId: 'fixture', secret: 'fixture', wsUrl } },
      bridge: { enabled: true, model, provider, persistSessions: false },
    };
    save();
    writeFileSync(join(home, '.lark-cli/config.json'), '{invalid-fixture-secret');
    writeFileSync(join(home, 'signed-out'), '');
    server.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const { cmd, headers, body } = JSON.parse(raw);
        socket.send(JSON.stringify({ headers, errcode: 0, errmsg: 'ok' }));
        if (cmd === 'aibot_subscribe') server.emit('ready', socket);
        if (body?.stream?.finish) server.emit('reply', body.stream.content);
      });
    });
    const signal = AbortSignal.timeout(30000);
    for (const phase of ['restart', 'recovery']) {
      const ready = once(server, 'ready', { signal });
      if (phase === 'restart') await harness.restart(ctx);
      else {
        const pid = Number(readFileSync(pidFile, 'utf8'));
        assert(Number.isInteger(pid) && pid > 1);
        process.kill(pid, 'SIGKILL');
      }
      const [socket] = await ready;
      await (await harness.harness(ctx)).ready(ctx);
      harness.respond([
        (input) => {
          assert.match(JSON.stringify(input.messages), new RegExp('hello after ' + phase));
          assert.equal(input.tools?.length ?? 0, 0);
          return fauxAssistantMessage([fauxText('unattended ' + phase)]);
        },
      ]);
      const reply = once(server, 'reply', { signal });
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
            text: { content: 'hello after ' + phase },
          },
        }),
      );
      assert.equal((await reply)[0], 'unattended ' + phase);
    }
    assert(
      notices.some((line) => line.includes('[pi-wecom]') && line.includes('wecom-cli auth init')),
    );
    assert(
      notices.some((line) => line.includes('[pi-lark]') && line.includes('initialization failed')),
    );
    assert(!notices.join('').includes('invalid-fixture-secret'));
    console.log(
      'Unattended WeCom replies after worker restart and Work recovery, and startup warnings passed',
    );
  } finally {
    console.error = log;
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
}
