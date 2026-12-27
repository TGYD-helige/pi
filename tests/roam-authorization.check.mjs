// After building packages/shared, run with Node 26.15.1:
// node tests/roam-authorization.check.mjs /path/to/node_modules/@earendil-works/pi-roam
// A server-owned worker delivers signed-in answers to suspended tool calls.
import { buildRoamExtension } from '../packages/shared/roam/extension/build.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  symlinkSync,
  realpathSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const sdk = realpathSync(process.argv[2]);
const home = realpathSync(mkdtempSync(join(tmpdir(), 'pi-shared-authorization-')));
const folder = join(home, 'work'),
  agent = join(home, '.pi', 'agent');
mkdirSync(folder);
mkdirSync(agent, { recursive: true });
for (const key of Object.keys(process.env))
  if (!['PATH', 'TMPDIR', 'LANG', 'TEMP', 'TMP'].includes(key)) delete process.env[key];
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  PI_CODING_AGENT_DIR: agent,
  PI_AGENT_HOME: agent,
});
const api = (path) => import(pathToFileURL(join(sdk, 'dist', path + '.js')).href);

let server;
try {
  const root = join(home, 'fixture');
  const plugin = join(home, 'installed');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'node_modules/@amaster.ai'), { recursive: true });
  symlinkSync(resolve('packages/shared'), join(home, 'shared'), 'junction');
  symlinkSync(
    resolve('packages/shared'),
    join(root, 'node_modules/@amaster.ai/pi-shared'),
    'junction',
  );
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'pi-policy-fixture',
      version: '1.0.0',
      description: 'Authorization fixture',
      chord: { plugins: ['dist/roam'] },
    }),
  );
  writeFileSync(
    join(root, 'src/roam.ts'),
    `
export const profile = { authorize: true };
export function registerFeature(host) {
  host.listen('tool_call', ({toolName, input}, ctx) => {
    if (toolName !== 'bash') return;
    const session = input.command.includes('grant.txt');
    const answer = ctx.requestApproval('Approve fixture write?', input.command, session);
    if (answer !== (session ? 'session' : 'once')) return {block:true, reason:'Approval required'};
  });
}
`,
  );
  await buildRoamExtension(root);
  const archive = join(home, 'fixture.tgz');
  execFileSync('tar', ['-czf', archive, '-C', root, 'package.json', 'dist']);
  mkdirSync(plugin);
  execFileSync('tar', ['-xzf', archive, '-C', plugin]);
  await api('src/api/v1/testing-register');
  const {
    BACKGROUND_CONTEXT,
    withAbortSignal,
    RequestInbox,
    Request,
    idOf,
    ThingsList,
    until,
    sessionOf,
    uuidv7,
    withTicks,
  } = await api('src/api/v1/index');
  const { Things, makeWorkspace } = await api('src/api/v1/server');
  const { Project } = await api('plugins/coding/contract');
  const { SessionWorkspace, AgentConversation, AgentKind } = await api('plugins/sessions/contract');
  const { testServer, TEST_MODEL_PROVIDER, owner, callAnswer, testModelProvider, ids, within } =
    await api('src/api/v1/testing');
  const ctx = withAbortSignal(AbortSignal.timeout(60000), BACKGROUND_CONTEXT);
  server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
  const person = await owner(server, ctx),
    client = await server.client(person, ctx);
  const by = { kind: 'person', person: person.person };
  const project = await server.host.root(async (c) => {
    const things = await c.get(Things, {});
    return (
      await makeWorkspace(
        things,
        Project,
        {
          workspace: await things.pi({}, c),
          name: 'Fixture',
          input: { folder: ids.folder(folder) },
          by,
        },
        c,
      )
    ).workspace;
  }, ctx);

  for (const mode of ['allow', 'reject', 'grant']) {
    const path = join(folder, mode + '.txt');
    const provider = await testModelProvider(
      server,
      {
        workspace: project,
        by: person,
        script: [callAnswer('bash', { command: 'echo checked >> ' + mode + '.txt' }), 'Finished'],
      },
      ctx,
    );
    const model = { provider, model: ids.model('faux-1'), thinking: 'off' };
    const session = await server.host.root(
      async (c) =>
        sessionOf(
          (
            await makeWorkspace(
              await c.get(Things, {}),
              SessionWorkspace,
              { workspace: project, name: mode, input: { model }, by },
              c,
            )
          ).workspace,
        ),
      ctx,
    );
    await client.root(async (c) => {
      const list = await c.get(ThingsList, { workspace: session, kind: AgentKind.name, from: '' });
      const [row] = (await until(list.list, (x) => x.rows.length > 0, within('agent', c))).rows;
      const agent = await c.get(AgentKind.contract, {
        workspace: session,
        thing: idOf(AgentKind, row),
      });
      const conversation = await until(agent.main, (x) => x !== null, within('main', c));
      const feed = await c.get(AgentConversation, { session, conversation });
      const inbox = await c.get(RequestInbox, {});
      const watching = await inbox.revision.watch(c);
      try {
        await withTicks(feed, 'send').submit(
          { parts: ['Run fixture'], whenBusy: 'steer', requestId: uuidv7() },
          c,
        );
        const finished = until(
          withTicks(feed, 'read').view,
          (v) =>
            v?.entries.some(
              (e) => e.kind === 'pi.assistant' && JSON.stringify(e.model).includes('Finished'),
            ),
          within('answer', c),
        );
        const premature = () =>
          finished.then((view) => {
            const result = view.entries.findLast((e) => e.kind === 'pi.tool-result');
            assert.fail(
              'Tool finished before an approval request: ' +
                JSON.stringify(result?.model ?? []).slice(0, 300),
            );
          });
        let item;
        const deadline = within('approval', c);
        while (!item) {
          const before = inbox.revision.value;
          [item] = (await inbox.actionablePage({ limit: 10 }, c)).rows;
          if (!item)
            await Promise.race([until(inbox.revision, (v) => v !== before, deadline), premature()]);
        }
        assert.equal(existsSync(path), false);

        await (await c.get(Request, { request: item.request })).answer(
          {
            answer:
              mode === 'grant'
                ? { choice: 'Allow similar for this session' }
                : { allow: mode === 'allow' },
          },
          c,
        );
        const view = await finished;
        const result = view.entries.findLast((e) => e.kind === 'pi.tool-result').model[0];

        assert.equal(result.toolName, 'bash');
        assert.equal(
          Boolean(result.isError),
          mode === 'reject',
          JSON.stringify(result).slice(0, 300),
        );
        if (mode === 'reject') assert.equal(existsSync(path), false);
        else assert.equal(readFileSync(path, 'utf8'), 'checked\n');
        console.log('Verified authorize-only policy:', mode);
      } finally {
        await watching.stop();
      }
    }, ctx);
  }
} finally {
  if (server) await server.close((await api('src/api/v1/index')).BACKGROUND_CONTEXT);
  rmSync(home, { recursive: true, force: true });
}
