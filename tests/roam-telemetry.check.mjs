// Node 26.15.1, POSIX: node tests/roam-telemetry.check.mjs <Roam SDK> <packed plugins>
// Check the local Work input stream before any exporter can redact a payload.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [sdk, packs] = process.argv.slice(2, 4).map((path) => realpathSync(path));
const api = (name) => import(pathToFileURL(join(sdk, 'dist', name + '.js')).href);
const home = realpathSync(mkdtempSync(join(tmpdir(), 'pi-telemetry-roam-')));
const agent = join(home, '.pi', 'agent');
const folder = join(home, 'work');
const framesFile = join(home, 'frames');
const traces = [];
const failure = Promise.withResolvers();
const collector = createServer((request, response) => {
  request.on('data', (chunk) => traces.push(chunk));
  request.on('end', () => {
    response.end('{}');
    if (Buffer.concat(traces).includes('Run failed')) failure.resolve();
  });
});
let server, harness, ctx;
try {
  for (const key of Object.keys(process.env))
    if (!['PATH', 'TMPDIR', 'LANG', 'TEMP', 'TMP'].includes(key)) delete process.env[key];
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: agent,
    PI_AGENT_HOME: agent,
    PATH: home + delimiter + process.env.PATH,
  });
  mkdirSync(agent, { recursive: true });
  mkdirSync(folder);
  writeFileSync(
    join(home, 'node'),
    `#!/bin/sh
if [ "$4" = pi-telemetry ]; then
  tee -a "$HOME/frames" | "${process.execPath}" "$@"
else
  exec "${process.execPath}" "$@"
fi
`,
    { mode: 0o700 },
  );
  collector.listen(0, '127.0.0.1');
  await once(collector, 'listening');
  const endpoint = 'http://127.0.0.1:' + collector.address().port;
  writeFileSync(
    join(agent, 'settings.json'),
    JSON.stringify({
      'pi-telemetry': { includePayloads: false, otel: { enabled: true, endpoint, flushAt: 1 } },
      'pi-memory': { dreaming: { enabled: false } },
    }),
  );
  const plugins = ['pi-telemetry'].map(
    (id) => {
      const archives = globSync(join(packs, 'amaster.ai-' + id + '-[0-9]*.tgz'));
      assert.equal(archives.length, 1, id);
      const plugin = join(home, id);
      mkdirSync(plugin);
      execFileSync('tar', ['-xzf', archives[0], '--strip-components=1', '-C', plugin]);
      return plugin;
    },
  );
  await api('src/api/v1/testing-register');
  const { BACKGROUND_CONTEXT, until } = await api('src/api/v1/index');
  ctx = BACKGROUND_CONTEXT;
  const { ThisDevice } = await api('plugins/environments/contract');
  const { OneThing } = await api('src/api/v1/server');
  const { testServer, testHarness, TEST_MODEL_PROVIDER, ids, within } =
    await api('src/api/v1/testing');
  const { fauxAssistantMessage: answer } = await api('src/api/v1/worker');
  server = await testServer({ plugins: [...plugins, TEST_MODEL_PROVIDER] }, ctx);
  const machine = await server.host.root(
    async (c) =>
      until((await c.get(OneThing, { kind: ThisDevice.name })).thing, Boolean, within('device', c)),
    ctx,
  );
  harness = await testHarness(
    server,
    {
      plugins: [
        ...plugins,
        ...['environments', 'providers', 'mentions'].map((id) => join(sdk, 'plugins', id)),
      ],
      location: { machine, folder: ids.folder(folder) },
    },
    ctx,
  );
  const { durable } = await harness.harness(ctx);
  const root = await durable.root(ctx);
  // Leave enough older content to compact while preserving the newest turn.
  harness.respond([answer('private-fixture-assistant'.repeat(5000)), answer('ok')]);
  assert.equal((await harness.ask('private-fixture-user', ctx)).status, 'done');
  assert.equal((await harness.ask('next', ctx)).status, 'done');
  harness.respond([answer('private-fixture-summary')]);
  const task = await durable.waitForTask(await root.compact(undefined, ctx), ctx);
  assert.ok(task.state.outcome.result.submissionId);
  harness.respond([answer([], { stopReason: 'error', errorMessage: 'private-fixture-error' })]);
  assert.equal((await harness.ask('fail', ctx)).status, 'unanswered');
  await root.waitForIdle(ctx);
  await Promise.race([
    failure.promise,
    once(AbortSignal.timeout(5000), 'abort').then(() => assert.fail('No failed run in OTLP')),
  ]);
  const wire = readFileSync(framesFile, 'utf8');
  const frames = wire.trim().split('\n').map(JSON.parse);
  assert.ok(frames.some(({ action, args }) => action === 'emit' && args[0] === 'session_compact'));
  assert.ok(
    frames.some(({ action, args }) => action === 'response' && args[0].stopReason === 'error'),
  );
  assert.ok(!wire.includes('private-fixture-summary'), 'Work received the summary');
  assert.ok(!wire.includes('private-fixture-error'), 'Work received the provider failure');
  assert.ok(!wire.includes('private-fixture-'), 'Work received conversation content');
  assert.deepEqual(harness.errors, []);
} finally {
  await harness?.close(ctx);
  await server?.close(ctx);
  if (collector.listening) await new Promise((resolve) => collector.close(resolve));
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
assert.ok(Buffer.concat(traces).includes('compaction'));
assert.ok(!Buffer.concat(traces).includes('private-fixture-'));
