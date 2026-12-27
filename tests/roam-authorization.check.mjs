// After building packages/shared, run with Node 26.15.1:
// node tests/roam-authorization.check.mjs /path/to/node_modules/@earendil-works/pi-roam
// Pass a second argument with packed pi-security, pi-memory-mem0, pi-memory and pi-task-scheduler to exercise the real policies.
// A server-owned worker delivers signed-in answers to suspended tool calls.
import { buildRoamExtension } from '../packages/shared/roam/extension/build.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  globSync,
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

const packs = process.argv[3];
let server;
const deleted = [];
const mem0 = createServer((req, res) => {
  if (req.method === 'DELETE') deleted.push(req.url);
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify({
      results: ['first', 'second', 'latest'].map((id, i) => ({
        id,
        memory: 'same',
        created_at: 2023 + i + '-01-01',
      })),
    }),
  );
});

function install(id) {
  const { version } = JSON.parse(readFileSync(resolve('packages', id, 'package.json'), 'utf8'));
  const plugin = join(home, id);
  mkdirSync(plugin);
  execFileSync('tar', [
    '-xzf',
    resolve(packs, 'amaster.ai-' + id + '-' + version + '.tgz'),
    '--strip-components=1',
    '-C',
    plugin,
  ]);
  return plugin;
}

function policy(mode) {
  writeFileSync(
    join(agent, 'settings.json'),
    JSON.stringify({
      'pi-memory': {
        dreaming: { enabled: mode === 'dream', minTurnsSinceLastRun: 1, minHoursSinceLastRun: 0 },
      },
      'pi-memory-mem0': {
        mode: 'self-hosted',
        memoryMode: 'active',
        userId: 'fixture',
        baseUrl: 'http://127.0.0.1:' + mem0.address().port,
      },
      'pi-security': {
        profile: 'fixture',
        security: {
          profiles: {
            fixture: {
              extends: 'default',
              rules:
                mode === 'scheduler'
                  ? [
                      {
                        id: 'scheduled-list',
                        tools: ['scheduler_list'],
                        triggers: ['cron'],
                        senderTrusts: ['service'],
                        priority: 999,
                        decision: { kind: 'deny', reason: 'Scheduled list denied' },
                      },
                    ]
                  : mode === 'deny-second'
                    ? [
                        {
                          id: 'guard',
                          tools: ['mem0_memory'],
                          args: { action: 'delete', memory_id: 'second' },
                          priority: 999,
                          decision: { kind: 'deny', reason: 'Protect the second entry' },
                        },
                      ]
                    : [],
            },
          },
        },
      },
    }),
  );
}

async function fixture() {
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
  return plugin;
}

try {
  if (packs) {
    mem0.listen(0, '127.0.0.1');
    await once(mem0, 'listening');
    policy();
  }
  const plugins = packs
    ? ['pi-security', 'pi-memory-mem0', 'pi-memory', 'pi-task-scheduler'].map(install)
    : [await fixture()];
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
  server = await testServer({ plugins: [...plugins, TEST_MODEL_PROVIDER] }, ctx);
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

  for (const mode of packs
    ? ['scheduler', 'dream', 'deny-second', 'allow-batch']
    : ['allow', 'reject', 'grant']) {
    if (packs) policy(mode === 'deny-second' ? undefined : mode);
    const path = join(folder, mode + '.txt');
    const provider = await testModelProvider(
      server,
      {
        workspace: project,
        by: person,
        script:
          mode === 'scheduler'
            ? [
                callAnswer('codemode', {
                  code: 'await tools.pi_task_scheduler__tools__scheduler_list({}); const {task}=await tools.pi_task_scheduler__tools__scheduler_create({type:"once",schedule:"+30m",prompt:"Scheduled check"}); return await tools.pi_task_scheduler__tools__scheduler_run_now({taskId:task.id})',
                }),
                'Scheduled',
                callAnswer('codemode', {
                  code: 'return await tools.pi_task_scheduler__tools__scheduler_list({})',
                }),
                'Checked policy',
              ]
            : mode === 'dream'
              ? ['First reply', 'Next reply', 'Next reply', 'Next reply']
              : [
                  packs
                    ? callAnswer('codemode', {
                        code: 'return await tools.pi_memory_mem0__tools__mem0({args:"dedup --apply"})',
                      })
                    : callAnswer('bash', { command: 'echo checked >> ' + mode + '.txt' }),
                  'Finished',
                ],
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
      const sessionAgent = await c.get(AgentKind.contract, {
        workspace: session,
        thing: idOf(AgentKind, row),
      });
      const conversation = await until(sessionAgent.main, (x) => x !== null, within('main', c));
      const feed = await c.get(AgentConversation, { session, conversation });
      if (mode === 'scheduler') {
        await withTicks(feed, 'send').submit(
          { parts: ['Schedule a check'], whenBusy: 'steer', requestId: uuidv7() },
          c,
        );
        const view = await until(
          withTicks(feed, 'read').view,
          (v) =>
            v?.entries.some(
              (e) =>
                e.kind === 'pi.assistant' && JSON.stringify(e.model).includes('Checked policy'),
            ),
          within('scheduled answer', c),
        );
        const results = view.entries.filter((e) => e.kind === 'pi.tool-result');
        assert.equal(results.length, 2);
        assert.equal(results[0].model[0].isError, false);
        assert.match(JSON.stringify(results.at(-1)?.model), /Scheduled list denied/);
        console.log('Verified scheduled tool policy');
        return;
      }
      if (mode === 'dream') {
        const cli = join(agent, 'memories', 'dreaming-state.json');
        mkdirSync(join(agent, 'memories'), { recursive: true });
        writeFileSync(cli, '{invalid');
        const state = () =>
          globSync('*/dreaming-state.json', { cwd: join(agent, 'roam/pi-memory') });
        for (const part of ['First', 'Next']) {
          await withTicks(feed, 'send').submit(
            { parts: [part + ' message'], whenBusy: 'steer', requestId: uuidv7() },
            c,
          );
          await until(
            withTicks(feed, 'read').view,
            (v) =>
              v?.entries.some(
                (e) =>
                  e.kind === 'pi.assistant' && JSON.stringify(e.model).includes(part + ' reply'),
              ),
            within('answer', c),
          );
          if (part === 'First') assert.deepEqual(state(), []);
        }
        const deadline = AbortSignal.timeout(10000);
        while (!state().length) {
          deadline.throwIfAborted();
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const saved = JSON.parse(readFileSync(join(agent, 'roam/pi-memory', state()[0]), 'utf8'));
        assert.equal(saved.lastSessionCount, 1);
        assert.ok(Number.isFinite(Date.parse(saved.lastConsolidatedAt)));
        assert.equal(readFileSync(cli, 'utf8'), '{invalid');
        console.log('Verified independent Roam progress with an unreadable CLI checkpoint');
        return;
      }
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

        assert.deepEqual(deleted, []);
        if (mode === 'deny-second') policy(mode);
        await (await c.get(Request, { request: item.request })).answer(
          {
            answer:
              mode === 'grant'
                ? { choice: 'Allow similar for this session' }
                : { allow: !!packs || mode === 'allow' },
          },
          c,
        );
        const view = await finished;
        const result = view.entries.findLast((e) => e.kind === 'pi.tool-result').model[0];

        if (packs) {
          const denied = mode === 'deny-second';
          assert.deepEqual(deleted, denied ? [] : ['/memories/first', '/memories/second']);
          assert.match(JSON.stringify(result), denied ? /tool_call_blocked/ : /removed 2/);
          console.log('Verified Mem0 policy', mode);
          return;
        }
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
  if (mem0.listening) await new Promise((resolve) => mem0.close(resolve));
  if (server) await server.close((await api('src/api/v1/index')).BACKGROUND_CONTEXT);
  rmSync(home, { recursive: true, force: true });
}
