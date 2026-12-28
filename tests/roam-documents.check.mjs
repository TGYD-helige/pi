// After pnpm build, run with Node 26: node tests/roam-documents.check.mjs <pi-roam directory>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempDisposableSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildRoamExtension } from '../packages/shared/roam/extension/build.mjs';

const sdk = realpathSync(process.argv[2]);
const api = (path) => import(pathToFileURL(join(sdk, 'dist', path + '.js')).href);
using temp = mkdtempDisposableSync(join(tmpdir(), 'pi-shared-documents-'));
const home = realpathSync(temp.path);
const agent = join(home, '.pi', 'agent');
const root = join(home, 'fixture');
const plugin = join(home, 'installed');
for (const key of Object.keys(process.env))
  if (!['PATH', 'TMPDIR', 'LANG', 'TMP', 'TEMP'].includes(key)) delete process.env[key];
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  PI_AGENT_HOME: agent,
  PI_CODING_AGENT_DIR: agent,
});
for (const dir of [agent, plugin, join(root, 'src'), join(root, 'node_modules/@amaster.ai')])
  mkdirSync(dir, { recursive: true });
symlinkSync(resolve('packages/shared'), join(home, 'shared'), 'junction');
symlinkSync(
  resolve('packages/shared'),
  join(root, 'node_modules/@amaster.ai/pi-shared'),
  'junction',
);
writeFileSync(
  join(root, 'package.json'),
  JSON.stringify({
    name: 'pi-doc-fixture',
    version: '1.0.0',
    description: 'Work document test',
    chord: { plugins: ['dist/roam'] },
  }),
);
writeFileSync(
  join(root, 'src/roam.ts'),
  `
import { watchFile, unwatchFile } from 'node:fs';
export const profile = { documents: true };
export function registerFeature(host) {
  const initial = host.document({key: 'first'}, AbortSignal.timeout(5000));
  host.tool({
    name: 'state', description: 'Read, save or retire a document',
    parameters: { type: 'object', properties: { key: {type:'string'}, action: {type:'string'} }, required:['key','action'] },
    async execute(call, {key, action}, signal) {
      if (action === 'listen') {
        watchFile('trigger', { interval: 25 }, (stat) => {
          if (!stat.size) return;
          unwatchFile('trigger');
          void host.document({key, value: {text: key}}, AbortSignal.timeout(5000));
        });
      }
      if (action === 'save') await host.document({key, value: {text: key}}, signal);
      if (action === 'clear') await host.document({key, value: null}, signal);
      const value = action === 'initial' ? await initial : await host.document({key}, signal);
      return {content: [{type:'text', text: value?.text ?? 'empty'}], structuredContent: {text: value?.text ?? 'empty'}};
    },
  });
}
`,
);
await buildRoamExtension(root);
const archive = join(home, 'plugin.tgz');
execFileSync('tar', ['-czf', archive, '-C', root, 'package.json', 'dist']);
execFileSync('tar', ['-xzf', archive, '-C', plugin]);
await api('src/api/v1/testing-register');
const { BACKGROUND_CONTEXT: ctx, until } = await api('src/api/v1/index');
const { ThisDevice } = await api('plugins/environments/contract');
const { OneThing } = await api('src/api/v1/server');
const { testServer, testHarness, TEST_MODEL_PROVIDER, ids, within } =
  await api('src/api/v1/testing');
const { fauxAssistantMessage, fauxText, fauxToolCall } = await api('src/api/v1/worker');
await using cleanup = new AsyncDisposableStack();
const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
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
const folder = join(home, 'work');
mkdirSync(folder);
const harness = await testHarness(
  server,
  {
    plugins: [
      plugin,
      join(sdk, 'plugins/environments'),
      join(sdk, 'plugins/providers'),
      join(sdk, 'plugins/mentions'),
    ],
    location: { machine, folder: ids.folder(folder) },
  },
  ctx,
);
cleanup.defer(() => harness.close(ctx));

async function check(key, action, expected) {
  const code =
    'return await tools.pi_doc_fixture__tools__state(' + JSON.stringify({ key, action }) + ')';
  harness.respond([
    fauxAssistantMessage([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('ok')]),
  ]);
  assert.equal((await harness.ask('test', ctx)).status, 'done');
  const result = harness.results().at(-1);
  assert.equal(result.tool, 'codemode');
  assert.equal(result.isError, false, result.text);
  assert.equal(JSON.parse(result.text.split('Output:\n').at(-1)).text, expected);
}
await check('first', 'save', 'first');
await check('second', 'save', 'second');
await harness.restart(ctx);
await check('first', 'initial', 'first');
await check('first', 'clear', 'empty');
await harness.restart(ctx);
await check('first', 'initial', 'empty');
await check('second', 'read', 'second');

// Simulate a background delivery. Restart while its Durable transaction is in progress.
await check('pending', 'listen', 'empty');
const { durable } = await harness.harness(ctx);
const commit = durable.commit.bind(durable);
const entered = Promise.withResolvers();
durable.commit = (change, context, options) => commit(async (tx) => {
  const value = await change(tx);
  entered.resolve();
  await delay(300, undefined, { signal: context.abortSignal });
  return value;
}, context, options);
writeFileSync(join(folder, 'trigger'), 'go');
await Promise.race([
  entered.promise,
  delay(5000, null, { ref: false }).then(() => assert.fail('No commit')),
]);
await harness.restart(ctx);
await check('pending', 'read', 'pending');
assert.deepEqual(harness.errors, []);
console.log('Verified Work document recovery and isolated retirement through a packed Roam plugin');
