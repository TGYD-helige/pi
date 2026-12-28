// node tests/roam-feishu.check.mjs <Roam SDK directory> <pi-channels.tgz>
// node tests/roam-feishu.check.mjs <Roam SDK directory> <pi-lark.tgz> --lark
// Exercise stuck sends, reset, reload and the real 30-second concurrency limit.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempDisposableSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { withPackedPlugin } from './roam-local.mjs';

// Keep downloaded images isolated and exercise URL escaping in the CLI import.
using temp = mkdtempDisposableSync(join(tmpdir(), 'pi-channels-feishu-#'));
Object.assign(process.env, { TMPDIR: temp.path, TMP: temp.path, TEMP: temp.path });

if (process.argv.includes('--lark')) {
  writeFileSync(join(temp.path, 'lark-cli'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await withPackedPlugin('pi-lark', async ({ agent, harness, ctx, api, plugin, work }) => {
    const { fauxAssistantMessage, fauxText } = await api('src/api/v1/worker');
    const file = join(temp.path, 'config.json');
    const conflict = JSON.stringify({ currentApp: 'old', apps: [{ appId: 'old', name: 'requested' }] });
    writeFileSync(join(agent, 'settings.json'), JSON.stringify({
      'pi-lark': { appId: 'requested', appSecret: 'fixture' },
    }));
    symlinkSync(join(process.cwd(), 'packages/pi-lark/node_modules'), join(plugin, 'node_modules'), 'dir');
    const { default: lark } = await import(pathToFileURL(join(plugin, 'dist/index.js')).href);
    const { createAgentSession, DefaultResourceLoader, SessionManager } = await import(
      '../packages/pi-lark/node_modules/@earendil-works/pi-coding-agent/dist/index.js'
    );
    async function cliSkills() {
      const resourceLoader = new DefaultResourceLoader({
        cwd: work, agentDir: agent, noExtensions: true, extensionFactories: [lark],
      });
      await resourceLoader.reload();
      const { session } = await createAgentSession({
        cwd: work, agentDir: agent, resourceLoader, sessionManager: SessionManager.inMemory(work),
      });
      try {
        await session.bindExtensions({});
        return resourceLoader.getSkills().skills.some(skill => skill.name === 'lark-im');
      } finally {
        session.dispose();
      }
    }
    async function roamSkills() {
      await harness.restart(ctx);
      let prompt;
      harness.respond([(input) => {
        prompt = JSON.stringify(input.messages);
        return fauxAssistantMessage([fauxText('done')]);
      }]);
      assert.equal((await harness.ask('List available skills', ctx)).status, 'done');
      return prompt.includes('lark-im');
    }
    for (const discover of [cliSkills, roamSkills]) {
      writeFileSync(file, conflict);
      assert.equal(await discover(), false, 'skills exposed despite a conflicting profile');
      assert.equal(await readFile(file, 'utf8'), conflict);
      writeFileSync(file, '{}');
      assert.equal(await discover(), true);
      assert.equal(JSON.parse(await readFile(file, 'utf8')).currentApp, 'requested');
    }
    console.log('Verified Lark skills follow successful app selection');
  }, { PATH: temp.path + ':' + process.env.PATH, LARKSUITE_CLI_CONFIG_DIR: temp.path });
} else await withPackedPlugin('pi-channels', async (runtime) => {
  const { api, agent, work, plugin, harness, ctx, provider, model } = runtime;
  const { fauxAssistantMessage, fauxText, fauxToolCall } = await api('src/api/v1/worker');
  const signal = AbortSignal.timeout(75000);
  const cliPrompts = [];
  const turns = [];
  const gateway = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/v1/chat/completions') {
      cliPrompts.push(JSON.parse(body).messages);
      const delta = { role: 'assistant', content: 'CLI reply ' + cliPrompts.length };
      const chunk = { choices: [{ index: 0, delta, finish_reason: 'stop' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
      return;
    }
    if (req.url.includes('/resources/')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.write('partial image');
      gateway.emit('download', res);
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/internal/channel-sessions/turn') {
      turns.push(JSON.parse(body));
      res.end('{}');
      return;
    }
    if (req.url.includes('/auth/')) {
      res.end(JSON.stringify({ code: 0, tenant_access_token: 'fixture', expire: 7200 }));
      return;
    }
    gateway.emit(
      'reply',
      req.url,
      () => res.end('{"code":0,"data":{}}'),
      res,
      JSON.parse(body).content,
    );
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
    const configure = (dir, provider, model) =>
      writeFileSync(
        join(dir, 'settings.json'),
        JSON.stringify({
          'pi-channels': {
            adapters: { feishu },
            bridge: {
              enabled: true,
              maxConcurrent: 1,
              provider,
              model,
              persistSessions: true,
              apiBase: feishu.domain,
            },
          },
        }),
      );
    async function send(id, chat, content = { text: id }) {
      const body = JSON.stringify({
        schema: '2.0',
        header: { event_id: id, event_type: 'im.message.receive_v1' },
        event: {
          sender: { sender_id: { open_id: chat } },
          message: {
            message_id: id,
            chat_id: chat,
            chat_type: 'p2p',
            message_type: content.image_key ? 'image' : 'text',
            content: JSON.stringify(content),
          },
        },
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHash('sha256')
        .update(timestamp + id + feishu.encryptKey + body)
        .digest('hex');
      const headers = {
        connection: 'close',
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
    async function exchange(id, text = id) {
      const [reply] = await Promise.all([
        once(gateway, 'reply', { signal: AbortSignal.timeout(10000) }),
        send(id, 'recovery', { text }),
      ]);
      const [url, confirm, response, content] = reply;
      assert.ok(url.includes('/' + id + '/reply'), url);
      if (text === '/new') assert.match(content, /Session reset/);
      if (id.startsWith('blocked')) return response;
      confirm();
      return content;
    }
    async function expectCancelled(response) {
      if (!response.destroyed) await once(response, 'close', { signal: AbortSignal.timeout(3000) });
      assert.equal(response.writableEnded, false);
    }
    async function checkImageCleanup(id, stuck, reload) {
      const images = () =>
        readdirSync(temp.path).filter((name) => name.startsWith('pi-channels-feishu-image-'));
      const pending = once(gateway, 'download', { signal: AbortSignal.timeout(5000) });
      const incoming = send(id, 'recovery', { image_key: 'img_fixture' });
      const [download] = await pending;
      const started = AbortSignal.timeout(5000);
      while (!images().length) await delay(20, undefined, { signal: started });
      const reloaded = reload?.();
      // Cancellation tells us the old bridge has stopped. Finish its image only now.
      if (stuck) await expectCancelled(stuck);
      download.end();
      await Promise.all([incoming, reloaded]);
      const cleaned = AbortSignal.timeout(8000);
      while (images().length && !cleaned.aborted) await delay(20);
      assert.deepEqual(images(), [], id + ' left a downloaded image behind');
    }

    // Run the packed CLI extension and its actual Pi child against a local model.
    const cliDir = join(work, 'cli-agent');
    mkdirSync(cliDir);
    process.env.PI_CODING_AGENT_DIR = cliDir;
    const modules = join(plugin, '..', 'node_modules');
    symlinkSync(
      new URL('../packages/pi-channels/node_modules', import.meta.url),
      modules,
      'junction',
    );
    const { createAgentSession, DefaultResourceLoader, ProjectTrustStore, SessionManager } =
      await import(
        pathToFileURL(join(modules, '@earendil-works/pi-coding-agent/dist/index.js')).href
      );
    const fixture = {
      api: 'openai-completions',
      baseUrl: feishu.domain + '/v1',
      apiKey: 'fixture',
      models: [{ id: 'local', name: 'Local' }],
    };
    writeFileSync(join(cliDir, 'models.json'), JSON.stringify({ providers: { fixture } }));
    configure(cliDir, 'fixture', 'local');
    let events, received;
    const resourceLoader = new DefaultResourceLoader({
      cwd: work,
      agentDir: cliDir,
      noExtensions: true,
      noSkills: true,
      additionalExtensionPaths: [join(plugin, 'dist/index.js')],
      extensionFactories: [
        (pi) => {
          events = pi.events;
          events.on('channel:receive', (message) => {
            gateway.emit('received', message.metadata?.messageId);
            if (message.metadata?.messageId !== 'cli-off') return;
            received = Promise.all(
              [100, 4000].map(async (ms) => {
                await delay(ms);
                return readFile(message.attachments[0].path, 'utf8');
              }),
            ).catch((error) => error.code);
          });
        },
      ],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: work,
      agentDir: cliDir,
      resourceLoader,
      sessionManager: SessionManager.inMemory(work),
    });
    try {
      await session.bindExtensions({});
      const files = () => readdirSync(join(work, '.pi/channel-sessions'));
      const stuck = await exchange('blocked-cli');
      assert.equal(files().length, 1);
      await exchange('cli-reset', '/new');
      await expectCancelled(stuck);
      assert.deepEqual(files(), []);
      const restarting = await exchange('blocked-cli-reload');
      await checkImageCleanup('cli-image', restarting, () => session.prompt('/channel reload'));
      await session.prompt('/channel bridge off');
      await checkImageCleanup('cli-off');
      assert.deepEqual(await received, ['partial image', 'partial image']);
      assert.equal(cliPrompts.length, 2);
      await session.prompt('/channel bridge on');
      assert.match(await exchange('cli-resumed'), /CLI reply 3/);
      assert.doesNotMatch(JSON.stringify(cliPrompts[1]), /CLI reply 1/);
      assert.match(JSON.stringify(cliPrompts[2]), /CLI reply 2/);
      console.log(
        'Verified CLI /new, reload, image cleanup and persisted history during stuck sends',
      );

      async function listen(options) {
        const result = await new Promise((callback) =>
          events.emit('channel:ensure-listening', { adapter: 'feishu', ...options, callback }),
        );
        assert.equal(result.ok, true, result.error);
      }
      const busy = await exchange('blocked-owner');
      await send('waiting', 'second-chat');
      assert.match(await exchange('queued-status', '/status'), /Queued: 1/);
      const adapters = { feishu: { ...feishu, appId: 'replacement' } };
      await listen({ config: { adapters } });
      busy.end('{"code":0,"data":{}}');
      assert.match(await exchange('after-replacement'), /CLI reply 5/);
      assert.equal(
        turns.some((turn) => turn.userMessage === 'waiting'),
        false,
      );
      assert.deepEqual(
        turns.filter((turn) => turn.userMessage === 'after-replacement').map((turn) => turn.phase),
        ['started', 'completed'],
      );
      console.log('Verified queued turn isolation during listener replacement');

      await session.prompt('/channel bridge off');
      let captured;
      events.emit('channel:capture', {
        adapter: 'feishu',
        callback: (result) => {
          captured = result;
        },
      });
      await checkImageCleanup('captured-image');
      assert.equal(captured?.message.metadata.messageId, 'captured-image');
      assert.equal(cliPrompts.length, 5);

      const other = join(work, '..', 'other');
      const settings = (dir) => join(dir, '.pi', 'settings.json');
      const routes = { chat: { adapter: 'feishu', recipient: '', capture: true } };
      const blank = JSON.stringify({ 'pi-channels': { routes } });
      for (const dir of [work, other]) {
        mkdirSync(join(dir, '.pi'), { recursive: true });
        writeFileSync(settings(dir), blank);
      }
      const trust = new ProjectTrustStore(cliDir);
      trust.set(other, false);
      await listen({ config: { adapters, routes }, cwd: other });
      async function incoming(id) {
        const delivered = once(gateway, 'received', { signal: AbortSignal.timeout(5000) });
        await send(id, id);
        assert.deepEqual(await delivered, [id]);
      }
      await incoming('untrusted-chat');
      assert.equal(await readFile(settings(work), 'utf8'), blank);
      assert.equal(await readFile(settings(other), 'utf8'), blank);
      trust.set(other, true);
      for (const [id, options] of [
        ['retry', {}],
        ['foreign-retry', { cwd: work }],
      ]) {
        writeFileSync(settings(other), blank);
        await listen(options);
        await incoming(id);
        assert.equal(await readFile(settings(work), 'utf8'), blank);
        const saved = JSON.parse(await readFile(settings(other), 'utf8'));
        assert.equal(saved['pi-channels'].routes.chat.recipient, id);
      }
      console.log('Verified scoped CLI route capture and workspace trust');
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'exit' });
      session.dispose();
      process.env.PI_CODING_AGENT_DIR = agent;
    }

    configure(agent, provider, model);
    await harness.restart(ctx);
    const answer = (text) => fauxAssistantMessage([fauxText(text)]);
    harness.respond([answer('previous reply'), answer('unconfirmed reply')]);
    await exchange('prior');
    const blocked = await exchange('blocked-reset');
    await exchange('reset', '/new');
    await expectCancelled(blocked);
    using db = new DatabaseSync(join(agent, 'roam', 'pi-channels', 'sessions.sqlite'));
    const saved = () => db.prepare('SELECT messages FROM histories').all();
    assert.deepEqual(saved(), []);
    const prompts = [];
    const capture = (input) => {
      prompts.push(JSON.stringify(input.messages));
      return answer('after reset');
    };
    harness.respond([capture, answer('unconfirmed reload')]);
    await exchange('fresh');
    assert.doesNotMatch(prompts[0], /previous reply|unconfirmed reply/);
    const reloading = await exchange('blocked-reload');
    async function channel(args, expected) {
      const code = `return await tools.pi_channels__tools__channel({args:${JSON.stringify(args)}})`;
      harness.respond([
        fauxAssistantMessage([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' }),
        answer('done'),
      ]);
      assert.equal((await harness.ask('channel ' + args, ctx)).status, 'done');
      const result = harness.results().at(-1);
      assert.equal(result.tool, 'codemode');
      assert.equal(result.isError, false, result.text);
      assert.match(result.text, expected);
    }
    await checkImageCleanup('roam-image', reloading, () => channel('reload', /config reloaded/));
    await channel('bridge off', /bridge stopped/);
    await checkImageCleanup('roam-off');
    await channel('bridge on', /bridge started/);
    harness.respond([capture]);
    await exchange('resumed');
    assert.match(prompts[1], /after reset/);
    assert.doesNotMatch(prompts[1], /unconfirmed reload/);
    console.log('Verified Roam /new, reload and image cleanup during stuck sends');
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
    assert.ok(saved().some(({ messages }) => messages.includes('slow reply')));
    assert.deepEqual(harness.errors, []);
    console.log('Verified late Feishu delivery, per-chat ordering and saved Roam history');
  } finally {
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
  }
});
