// node tests/roam-image.check.mjs <Roam SDK directory> <pi-image-gen.tgz>
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withPackedPlugin } from './roam-local.mjs';

await withPackedPlugin(
  'pi-image-gen',
  async ({ api, agent, work, plugin, harness, ctx, provider }) => {
    const { fauxAssistantMessage, fauxText, fauxToolCall } = await api('src/api/v1/worker');
    const { FAUX_IMAGE } = await api('src/api/v1/testing/faux-model-provider/contract');
    const png = Buffer.from(FAUX_IMAGE, 'base64');
    const configure = (settings) =>
      writeFileSync(join(agent, 'settings.json'), JSON.stringify({ 'pi-image-gen': settings }));
    async function call(name, args) {
      const code =
        'return await tools.pi_image_gen__tools__' + name + '(' + JSON.stringify(args) + ')';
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
      await checkCli(plugin, agent, verify);
      console.log(
        'Verified packed CLI and Roam image selection, generation, edit and reference checks',
      );
    } finally {
      await new Promise((resolve) => gateway.close(resolve));
    }
  },
);

async function checkCli(plugin, agent, verify) {
  const cwd = join(agent, 'cli');
  mkdirSync(cwd);
  const deps = join(import.meta.dirname, '../packages/pi-image-gen/node_modules');
  symlinkSync(deps, join(plugin, 'node_modules'), 'junction');
  const { default: extension } = await import(pathToFileURL(join(plugin, 'dist/index.js')));
  const ai = await import(
    pathToFileURL(join(deps, '@earendil-works/pi-ai/dist/providers/faux.js'))
  );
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
    await verify(cwd, async (args, isError = false) => {
      scripted.setResponses([
        ai.fauxAssistantMessage(ai.fauxToolCall('image_generate', args), { stopReason: 'toolUse' }),
        ai.fauxAssistantMessage('ok'),
      ]);
      await session.prompt('test');
      assert.equal(events.length, 1);
      const event = events.pop();
      assert.equal(event.toolName, 'image_generate');
      assert.equal(event.isError, isError);
      return event.result.structuredContent ?? event.result.details;
    });
  } finally {
    session.dispose();
    await modelRuntime.dispose();
  }
}
