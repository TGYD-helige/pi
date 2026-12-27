// Run each check in its own Node process with an isolated Pi home.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function withPackedPlugin(name, check, env = {}) {
  const sdk = realpathSync(process.argv[2]);
  const api = (path) => import(pathToFileURL(join(sdk, 'dist', path + '.js')).href);
  const home = realpathSync(mkdtempSync(join(tmpdir(), name + '-roam-')));
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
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
    ...env,
  });
  for (const dir of [agent, work, plugin]) mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['-xzf', process.argv[3], '-C', plugin, '--strip-components=1']);
  await api('src/api/v1/testing-register');
  const { BACKGROUND_CONTEXT: ctx, until } = await api('src/api/v1/index');
  const { ThisDevice } = await api('plugins/environments/contract');
  const { OneThing } = await api('src/api/v1/server');
  const { testServer, testHarness, TEST_MODEL_PROVIDER, ids, within } =
    await api('src/api/v1/testing');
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
  const harness = await testHarness(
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
  cleanup.defer(() => harness.close(ctx));
  const { SessionSettings } = await api('plugins/harness/contract.worker');
  const { provider, model } = await harness.host.root(
    async (c) => (await harness.host.registry(SessionSettings, c)).value.model,
    ctx,
  );
  await check({ api, agent, work, plugin, harness, ctx, provider, model });
}
