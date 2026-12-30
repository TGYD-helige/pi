// Run one scenario per process with Node 26 and the corresponding packed plugin.
// node tests/roam-local.mjs <Roam SDK directory> <plugin.tgz> <attachments|image|video|wecom|feishu|lark>
// Both wecom and feishu take pi-channels. The lark scenario takes pi-lark.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempDisposableSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const scenario = process.argv[4];
switch (scenario) {
  case 'load':
    await loadPackedPlugins();
    break;
  case 'live': {
    const id = process.argv[5];
    const { liveCase, prepareLive } = await import('./roam-live.check.mjs');
    const env = { ...process.env };
    await withPackedPlugin(
      id,
      (runtime) => liveCase(id, env, runtime, callTool),
      {},
      (dirs) => prepareLive(id, env, dirs),
    );
    break;
  }
  case 'attachments':
    await withPackedPlugin('pi-attachments', checkAttachments);
    break;
  case 'image':
    await withPackedPlugin('pi-image-gen', checkImage);
    break;
  case 'video':
    await withPackedPlugin('pi-video-gen', checkVideo);
    break;
  case 'wecom':
    await checkWeCom();
    break;
  case 'feishu':
  case 'lark':
    await checkFeishu();
    break;
  default:
    await withPackedPlugin(scenario, async (runtime) => {
      const { checkExtension } = await import('./roam-extensions.check.mjs');
      await checkExtension(scenario, runtime, callTool, checkCli);
    });
}

async function withPackedPlugin(name, check, env = {}, prepareLive) {
  const sdk = realpathSync(process.argv[2]);
  const api = (path) => import(pathToFileURL(join(sdk, 'dist', path + '.js')).href);
  const home = realpathSync(mkdtempSync(join(tmpdir(), name + '-roam-')));
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const agent = join(home, '.pi', 'agent');
  const work = join(home, 'work');
  const plugin = join(home, 'plugin');
  for (const key of Object.keys(process.env)) {
    if (!['PATH', 'TMPDIR', 'LANG', 'TMP', 'TEMP', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT'].includes(key.toUpperCase())) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    PI_AGENT_HOME: agent,
    PI_CODING_AGENT_DIR: agent,
    ...env,
  });
  for (const dir of [agent, work, plugin]) mkdirSync(dir, { recursive: true });
  if (scenario === name) {
    const { prepare } = await import('./roam-extensions.check.mjs');
    prepare(name, home, agent);
  }
  execFileSync('tar', ['-xzf', process.argv[3], '-C', plugin, '--strip-components=1']);
  const plugins = [plugin];
  if (prepareLive) {
    await prepareLive({ agent, home, work });
    if (name !== 'pi-telemetry') {
      const telemetry = join(home, 'pi-telemetry');
      mkdirSync(telemetry);
      execFileSync('tar', ['-xzf', process.argv[7], '-C', telemetry, '--strip-components=1']);
      plugins.push(telemetry);
    }
  }
  await api('src/api/v1/testing-register');
  const { BACKGROUND_CONTEXT: ctx, until } = await api('src/api/v1/index');
  const { ThisDevice } = await api('plugins/environments/contract');
  const { OneThing } = await api('src/api/v1/server');
  const { testServer, testHarness, TEST_MODEL_PROVIDER, ids, within } = await api('src/api/v1/testing');
  const server = await testServer({ plugins: [...plugins, TEST_MODEL_PROVIDER] }, ctx);
  cleanup.defer(() => server.close(ctx));
  const machine = await server.host.root(
    async (c) =>
      until(
        (await c.get(OneThing, { kind: ThisDevice.name })).thing,
        (x) => x !== '',
        within('device', c),
      ),
    ctx,
  );
  if (prepareLive && (name === 'pi-goal' || name === 'pi-telemetry'))
    plugins.push(join(sdk, 'plugins/tools'));
  const harness = await testHarness(
    server,
    {
      plugins: [
        ...plugins,
        join(sdk, 'plugins/environments'),
        join(sdk, 'plugins/providers'),
        join(sdk, 'plugins/mentions'),
      ],
      location: { machine, folder: ids.folder(work) },
    },
    ctx,
  );
  cleanup.defer(() => harness.close(ctx));
  const { SessionSettings } = await api('plugins/harness/contract.worker');
  const { provider, model } = await harness.host.root(
    async (c) => (await harness.host.registry(SessionSettings, c)).value.model,
    ctx,
  );
  await check({ api, agent, work, machine, plugin, harness, ctx, provider, model, home });
}

async function callTool({ api, harness, ctx }, namespace, name, args) {
  const { fauxAssistantMessage, fauxText, fauxToolCall } = await api('src/api/v1/worker');
  const code =
    'return await tools.' + namespace + '__tools__' + name + '(' + JSON.stringify(args) + ')';
  harness.respond([
    fauxAssistantMessage([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('ok')]),
  ]);
  assert.equal((await harness.ask('test', ctx)).status, 'done');
  const result = harness.results().at(-1);
  assert.equal(result.tool, 'codemode');
  assert.equal(result.isError, false, result.text);
  return JSON.parse(result.text.split('Output:\n').at(-1));
}

async function checkVideo(runtime) {
  writeFileSync(join(runtime.agent, 'settings.json'), JSON.stringify({
    'pi-video-gen': { defaultModel: 'veo-3.1', providers: { openrouter: { apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1' } } },
  }));
  const invalid = { prompt: { visuals: 'sea', action: 'waves' }, durationSec: 4 };
  const rejected = await callTool(runtime, 'pi_video_gen', 'video_generate', invalid);
  assert.match(JSON.stringify(rejected), /style.*required/);

  const models = await callTool(runtime, 'pi_video_gen', 'video_gen', { args: 'models' });
  assert.match(models.message, /Registered models:/);
  const caps = await callTool(runtime, 'pi_video_gen', 'video_capabilities', {});
  assert.ok(caps.totalModels > 0);
  assert.deepEqual(runtime.harness.errors, []);
  await checkCli(
    'pi-video-gen',
    'video_capabilities',
    runtime.plugin,
    runtime.agent,
    async (_, call) => {
      const cli = await call({});
      assert.equal(cli.totalModels, caps.totalModels);
      assert.match(JSON.stringify(await call(invalid, true, 'video_generate')), /style.*required/);
    },
  );
  console.log('Verified packed CLI and Roam video capabilities and Roam command');
}

async function checkAttachments({ api, agent, work, plugin, harness, ctx }) {
  const { fauxAssistantMessage, fauxText } = await api('src/api/v1/worker');
  const text = 'Read @note.txt';
  writeFileSync(join(work, 'note.txt'), 'attachment-fixture-412');
  let prompt;
  harness.respond([
    (input) => {
      prompt = JSON.stringify(input.messages);
      return fauxAssistantMessage([fauxText('done')]);
    },
  ]);
  assert.equal((await harness.ask(text, ctx)).status, 'done');
  assert.match(prompt, /attachment-fixture-412/);
  assert.deepEqual(harness.errors, []);

  const deps = join(import.meta.dirname, '../packages/pi-attachments/node_modules');
  symlinkSync(deps, join(plugin, 'node_modules'), 'junction');
  const { default: extension } = await import(pathToFileURL(join(plugin, 'dist/index.js')));
  const { createAgentSession, DefaultResourceLoader, SessionManager } = await import(
    pathToFileURL(join(deps, '@earendil-works/pi-coding-agent/dist/index.js'))
  );
  const resourceLoader = new DefaultResourceLoader({
    cwd: work,
    agentDir: agent,
    noExtensions: true,
    extensionFactories: [extension],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: work,
    agentDir: agent,
    resourceLoader,
    sessionManager: SessionManager.inMemory(work),
  });
  try {
    await session.bindExtensions({ mode: 'rpc' });
    const result = await session.extensionRunner.emitInput(text, [], 'interactive');
    assert.equal(result.action, 'transform');
    assert.match(result.text, /attachment-fixture-412/);
  } finally {
    session.dispose();
  }
  console.log('Verified attachment content in packed CLI and Roam inputs');
}

async function checkImage({ api, agent, work, plugin, harness, ctx, provider }) {
  const { FAUX_IMAGE } = await api('src/api/v1/testing/faux-model-provider/contract');
  const png = Buffer.from(FAUX_IMAGE, 'base64');
  const configure = (settings) =>
    writeFileSync(join(agent, 'settings.json'), JSON.stringify({ 'pi-image-gen': settings }));
  const call = (name, args) => callTool({ api, harness, ctx }, 'pi_image_gen', name, args);
  const requests = [];
  const gateway = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, body: Buffer.concat(chunks) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ b64_json: FAUX_IMAGE }] }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  try {
    const args = { prompt: 'sea', filename: 'sea' };
    const path = join(work, '.pi/images/sea.png');
    configure({ defaultModel: provider + '/faux-image' });
    const rejected = await call('image_generate', args);
    assert.match(
      rejected.error?.message ?? '',
      /Unknown image model/,
      'Work must not borrow a host model',
    );
    assert.equal(existsSync(path), false);

    const baseUrl = 'http://127.0.0.1:' + gateway.address().port + '/v1';
    configure({
      defaultModel: 'fixture/art',
      customProviders: { fixture: { api: 'openai', apiKey: 'test', baseUrl } },
    });
    assert.match((await call('image_gen', { args: 'reload' })).message, /reloaded/);
    assert.match((await call('image_gen', { args: 'list' })).message, /fixture/);
    async function verify(cwd, generate) {
      requests.length = 0;
      const generated = await generate(args);
      assert.equal(generated.provider, 'fixture (custom)', generated.message);
      assert.equal(generated.images[0].path, join(cwd, '.pi/images/sea.png'));
      assert.deepEqual(readFileSync(generated.images[0].path), png);
      const edit = { prompt: 'waves', filename: 'edit', image: ['.pi/images/sea.png'] };
      const changed = await generate({ ...edit, imageSha256: '0'.repeat(64) }, true);
      assert.match(changed.error.message, /reference image changed/i);
      const imageSha256 = createHash('sha256').update(png).digest('hex');
      const edited = await generate({ ...edit, imageSha256 });
      assert.equal(edited.totalImages, 1, edited.message);
      assert.deepEqual(readFileSync(join(cwd, '.pi/images/edit.png')), png);
      assert.deepEqual(
        requests.map((r) => r.path),
        ['/v1/images/generations', '/v1/images/edits'],
      );
      assert.equal(JSON.parse(requests[0].body).prompt, 'sea');
      assert.ok(requests[1].body.includes('waves'));
      assert.ok(requests[1].body.includes(png));
    }
    await verify(work, (params) => call('image_generate', params));
    assert.deepEqual(harness.errors, []);
    await checkCli('pi-image-gen', 'image_generate', plugin, agent, verify);
    console.log(
      'Verified packed CLI and Roam image selection, generation, edit and reference checks',
    );
  } finally {
    await new Promise((resolve) => gateway.close(resolve));
  }
}

async function checkCli(name, toolName, plugin, agent, verify) {
  const cwd = join(agent, 'cli');
  mkdirSync(cwd);
  const deps = join(import.meta.dirname, '../packages', name, 'node_modules');
  symlinkSync(deps, join(plugin, 'node_modules'), 'junction');
  const { default: extension } = await import(pathToFileURL(join(plugin, 'dist/index.js')));
  const ai = await import('../packages/shared/node_modules/@earendil-works/pi-ai/dist/providers/faux.js');
  const { ModelRuntime, createAgentSession, DefaultResourceLoader, SessionManager } = await import(
    pathToFileURL(join(deps, '@earendil-works/pi-coding-agent/dist/index.js'))
  );
  const scripted = ai.fauxProvider();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: agent,
    noExtensions: true,
    noSkills: true,
    extensionFactories: [extension],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
  modelRuntime.registerNativeProvider(scripted.provider);
  const { session } = await createAgentSession({
    cwd,
    agentDir: agent,
    resourceLoader,
    modelRuntime,
    model: scripted.getModel(),
    sessionManager: SessionManager.inMemory(cwd),
  });
  try {
    await session.bindExtensions({ mode: 'rpc' });
    const events = [];
    session.subscribe((e) => {
      if (e.type === 'tool_execution_end') events.push(e);
    });
    await verify(cwd, async (args, isError = false, target = toolName) => {
      scripted.setResponses([
        ai.fauxAssistantMessage(ai.fauxToolCall(target, args), { stopReason: 'toolUse' }),
        ai.fauxAssistantMessage('ok'),
      ]);
      await session.prompt('test');
      assert.equal(events.length, 1);
      const event = events.pop();
      assert.equal(event.toolName, target);
      assert.equal(event.isError, isError);
      return event.result.structuredContent ?? event.result.details ?? event.result.content;
    }, { session, scripted });
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'exit' });
    session.dispose();
    await modelRuntime.dispose();
  }
}

async function readChannel({ api, harness, ctx, machine, work }, sender) {
  const { defineDocFamily, ROOT_CONVERSATION_ID } = await api('src/api/v1/worker');
  const { plugin } = await api('src/api/v1/index');
  const docs = defineDocFamily({
    kind: plugin('pi-channels').id('work-state'),
    family: true,
    version: 1,
    scope: 'conversation',
    history: 'latest',
    fork: 'initial',
    initial: () => ({ value: null }),
    checkpointWhen: () => true,
  });
  const key = createHash('sha256').update(JSON.stringify([machine, work, sender])).digest('hex');
  const { durable } = await harness.harness(ctx);
  return (await durable.snapshot(docs, ROOT_CONVERSATION_ID, key, ctx))?.value;
}

async function checkWeCom() {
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
      async (runtime) => {
        const { api, agent, harness, ctx, provider, model } = runtime;
        const { fauxAssistantMessage, fauxText } = await api('src/api/v1/worker');
        writeFileSync(
          join(agent, 'settings.json'),
          JSON.stringify({
            'pi-channels': {
              adapters: {
                wecom: {
                  type: 'wecom',
                  botId: 'fixture',
                  secret: 'fixture',
                  wsUrl: 'ws://127.0.0.1:' + socketServer.address().port,
                },
              },
              routes: { wecom: { adapter: 'unrelated', recipient: 'elsewhere' } },
              bridge: { enabled: true, provider, model, persistSessions: true },
            },
          }),
        );
        const signal = AbortSignal.timeout(30000);
        let held;
        socketServer.on('connection', (socket) => {
          socket.on('message', (raw) => {
            const { cmd, headers, body } = JSON.parse(raw);
            const reply = body?.stream?.finish && body.stream.content;
            if (reply === 'restarted reply') {
              held = () => socket.send(JSON.stringify({ headers, errcode: 0, errmsg: 'ok' }));
              socketServer.emit('reply', reply);
              return;
            }
            if (body?.stream?.finish === false && headers.req_id === 'queued')
              socketServer.emit('ack', body.stream.content);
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
        let [socket] = await ready;
        function send(phase) {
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
        }
        for (const phase of ['rejected', 'accepted', 'readback', 'restarted']) {
          if (phase === 'restarted') {
            const connected = once(socketServer, 'ready', { signal });
            await harness.restart(ctx);
            [socket] = await connected;
          }
          let history;
          harness.respond([
            (input) => {
              history = JSON.stringify(input.messages);
              return fauxAssistantMessage([fauxText(phase + ' reply')]);
            },
          ]);
          const reply = once(socketServer, 'reply', { signal });
          send(phase);
          assert.deepEqual(await reply, [phase + ' reply']);
          assert.doesNotMatch(history, /rejected reply/);
          if (phase === 'rejected') continue;
          if (phase === 'readback') assert.match(history, /accepted reply/);
          if (phase === 'restarted') {
            assert.match(history, /readback reply/);
            const ack = once(socketServer, 'ack', { signal: AbortSignal.timeout(3000) });
            const next = once(socketServer, 'reply', { signal });
            harness.respond([fauxAssistantMessage([fauxText('queued reply')])]);
            send('queued');
            assert.deepEqual(await ack, ['收到，正在处理...']);
            held();
            assert.deepEqual(await next, ['queued reply']);
          }
          // The adapter receives its confirmation after the gateway observes the reply.
          const lastReply = (phase === 'restarted' ? 'queued' : phase) + ' reply';
          for (;;) {
            const saved = await readChannel(runtime, 'wecom:sender');
            if (saved?.messages.at(-1)?.content[0]?.text === lastReply) {
              assert.doesNotMatch(JSON.stringify(saved), /rejected reply/);
              if (phase === 'restarted') assert.match(JSON.stringify(saved), /restarted reply/);
              break;
            }
            await delay(20, undefined, { signal });
          }
        }
        let ownerPrompt;
        harness.respond([(input) => {
          ownerPrompt = JSON.stringify(input.messages);
          return fauxAssistantMessage([fauxText('ok')]);
        }]);
        assert.equal((await harness.ask('owner turn', ctx)).status, 'done');
        assert.match(ownerPrompt, /owner turn/);
        assert.doesNotMatch(ownerPrompt, /accepted message|restarted reply/);
        assert.ok(!existsSync(join(agent, 'roam', 'pi-channels', 'history')));
        assert.deepEqual(
          unexpected,
          [],
          'Generic port variables must not receive channel transcripts',
        );
        console.log(
          'Verified WeCom delivery, Durable recovery across Worker restart and owner chat isolation',
        );
      },
      { PORT: port, DESKTOP_PORT: port },
    );
  } finally {
    for (const socket of socketServer.clients) socket.terminate();
    await new Promise((resolve) => socketServer.close(resolve));
    await new Promise((resolve) => unrelated.close(resolve));
  }
}

async function checkFeishu() {
  // Keep downloaded images isolated and exercise URL escaping in the CLI import.
  using temp = mkdtempDisposableSync(join(tmpdir(), 'pi-channels-feishu-#'));
  Object.assign(process.env, { TMPDIR: temp.path, TMP: temp.path, TEMP: temp.path });

  if (scenario === 'lark') {
    writeFileSync(join(temp.path, 'lark-cli'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    await withPackedPlugin(
      'pi-lark',
      async ({ agent, harness, ctx, api, plugin, work }) => {
        const { fauxAssistantMessage, fauxText } = await api('src/api/v1/worker');
        const file = join(temp.path, 'config.json');
        const conflict = JSON.stringify({
          currentApp: 'old',
          apps: [{ appId: 'old', name: 'requested' }],
        });
        writeFileSync(
          join(agent, 'settings.json'),
          JSON.stringify({
            'pi-lark': { appId: 'requested', appSecret: 'fixture' },
          }),
        );
        symlinkSync(
          join(process.cwd(), 'packages/pi-lark/node_modules'),
          join(plugin, 'node_modules'),
          'dir',
        );
        const { default: lark } = await import(pathToFileURL(join(plugin, 'dist/index.js')).href);
        const { createAgentSession, DefaultResourceLoader, SessionManager } = await import(
          '../packages/pi-lark/node_modules/@earendil-works/pi-coding-agent/dist/index.js'
        );
        async function cliSkills() {
          const resourceLoader = new DefaultResourceLoader({
            cwd: work,
            agentDir: agent,
            noExtensions: true,
            extensionFactories: [lark],
          });
          await resourceLoader.reload();
          const { session } = await createAgentSession({
            cwd: work,
            agentDir: agent,
            resourceLoader,
            sessionManager: SessionManager.inMemory(work),
          });
          try {
            await session.bindExtensions({});
            return resourceLoader.getSkills().skills.some((skill) => skill.name === 'lark-im');
          } finally {
            session.dispose();
          }
        }
        async function roamSkills() {
          await harness.restart(ctx);
          let prompt;
          harness.respond([
            (input) => {
              prompt = JSON.stringify(input.messages);
              return fauxAssistantMessage([fauxText('done')]);
            },
          ]);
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
      },
      { PATH: temp.path + ':' + process.env.PATH, LARKSUITE_CLI_CONFIG_DIR: temp.path },
    );
  } else
    await withPackedPlugin('pi-channels', async (runtime) => {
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
          if (!response.destroyed)
            await once(response, 'close', { signal: AbortSignal.timeout(3000) });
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
            turns
              .filter((turn) => turn.userMessage === 'after-replacement')
              .map((turn) => turn.phase),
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
        assert.equal(await readChannel(runtime, 'feishu:recovery'), undefined);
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
        await checkImageCleanup('roam-image', reloading, () =>
          channel('reload', /config reloaded/),
        );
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
        assert.match(JSON.stringify(await readChannel(runtime, 'feishu:one')), /slow reply/);
        assert.deepEqual(harness.errors, []);
        console.log('Verified late Feishu delivery, per-chat ordering and saved Roam history');
      } finally {
        gateway.closeAllConnections();
        await new Promise((resolve) => gateway.close(resolve));
      }
    });
}

// Load the actual packed plugins together, before any credentials are available.
async function loadPackedPlugins() {
  const sdk = realpathSync(process.argv[2]);
  const packs = realpathSync(process.argv[3]);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pi-roam-load-')));
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    PI_AGENT_HOME: join(home, '.pi/agent'),
    PI_CODING_AGENT_DIR: join(home, '.pi/agent'),
  });
  const plugins = [];
  for (const archive of readdirSync(packs)) {
    if (
      !archive.endsWith('.tgz') ||
      archive.startsWith('amaster.ai-pi-shared-') ||
      archive.startsWith('amaster.ai-pi-storage-')
    )
      continue;
    const folder = join(home, archive.slice(0, -4));
    mkdirSync(folder);
    execFileSync('tar', ['-xzf', join(packs, archive), '-C', folder, '--strip-components=1']);
    plugins.push(folder);
  }
  assert(plugins.length);
  const api = (path) => import(pathToFileURL(join(sdk, 'dist/src/api/v1', path + '.js')).href);
  await api('testing-register');
  const { BACKGROUND_CONTEXT: ctx } = await api('index');
  const { testServer } = await api('testing');
  const server = await testServer({ plugins }, ctx);
  await server.close(ctx);
  console.log('Loaded', plugins.length, 'packed plugins in Roam');
}
