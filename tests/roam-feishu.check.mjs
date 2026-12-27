// node tests/roam-feishu.check.mjs <Roam SDK directory> <pi-channels.tgz>
// Exercise the real 30-second confirmation deadline without delaying other chat IDs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { withPackedPlugin } from './roam-local.mjs';

await withPackedPlugin('pi-channels', async ({ api, agent, harness, ctx, provider, model }) => {
  const { fauxAssistantMessage, fauxText } = await api('src/api/v1/worker');
  const signal = AbortSignal.timeout(55000);
  const gateway = createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (req.url.includes('/auth/')) {
      res.end(JSON.stringify({ code: 0, tenant_access_token: 'fixture', expire: 7200 }));
      return;
    }
    gateway.emit('reply', req.url, () => res.end('{"code":0,"data":{}}'));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  try {
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const feishu = {
      type: 'feishu',
      appId: 'fixture',
      appSecret: 'fixture',
      encryptKey: 'local',
      domain: 'http://127.0.0.1:' + gateway.address().port,
      ackReactionEmoji: false,
      eventMode: 'http',
      incoming: { port },
    };
    writeFileSync(
      join(agent, 'settings.json'),
      JSON.stringify({
        'pi-channels': {
          adapters: { feishu },
          bridge: { enabled: true, maxConcurrent: 1, provider, model, persistSessions: true },
        },
      }),
    );
    await harness.restart(ctx);
    async function send(id, chat) {
      const body = JSON.stringify({
        schema: '2.0',
        header: { event_id: id, event_type: 'im.message.receive_v1' },
        event: {
          sender: { sender_id: { open_id: chat } },
          message: {
            message_id: id,
            chat_id: chat,
            chat_type: 'p2p',
            message_type: 'text',
            content: JSON.stringify({ text: id }),
          },
        },
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHash('sha256')
        .update(timestamp + id + feishu.encryptKey + body)
        .digest('hex');
      const headers = {
        'content-type': 'application/json',
        'x-lark-request-timestamp': timestamp,
        'x-lark-request-nonce': id,
        'x-lark-signature': signature,
      };
      for (;;) {
        try {
          const res = await fetch('http://127.0.0.1:' + port + '/feishu/events', {
            method: 'POST',
            body,
            headers,
            signal,
          });
          assert.equal(res.status, 200, await res.text());
          return;
        } catch (error) {
          if (error.cause?.code !== 'ECONNREFUSED') throw error;
          await delay(50, undefined, { signal });
        }
      }
    }
    const history = [];
    harness.respond(
      ['slow reply', 'other reply', 'next reply'].map((text) => (input) => {
        history.push(JSON.stringify(input.messages));
        return fauxAssistantMessage([fauxText(text)]);
      }),
    );
    const first = once(gateway, 'reply', { signal });
    await send('first', 'one');
    const [url, confirm] = await first;
    assert.match(url, /\/first\/reply/);
    const other = once(gateway, 'reply', { signal });
    await send('next', 'one');
    await send('other', 'two');
    const [otherUrl, accept] = await other;
    assert.match(otherUrl, /\/other\/reply/);
    assert.doesNotMatch(history[1], /slow reply/);
    const next = once(gateway, 'reply', { signal });
    accept();
    confirm();
    const [nextUrl, finish] = await next;
    assert.match(nextUrl, /\/next\/reply/);
    finish();
    assert.match(history[2], /slow reply/);
    using db = new DatabaseSync(join(agent, 'roam', 'pi-channels', 'sessions.sqlite'));
    const saved = db.prepare('SELECT messages FROM histories').all();
    assert.ok(saved.some(({ messages }) => messages.includes('slow reply')));
    assert.deepEqual(harness.errors, []);
    console.log('Verified late Feishu delivery, per-chat ordering and saved Roam history');
  } finally {
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
  }
});
