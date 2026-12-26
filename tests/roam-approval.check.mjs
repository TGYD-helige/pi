// Use a full server-owned worker. The in-process testHarness deliberately omits
// the sessions plugin's delivery of signed-in answers to parked tool tasks.
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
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
const home = realpathSync(mkdtempSync(join(tmpdir(), 'pi-security-roam-')));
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
const deleted = [];
const mem0 = createServer((req, res) => {
  if (req.method === 'DELETE') deleted.push(req.url);
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify({
      results: [
        { id: 'first', memory: 'same', created_at: '2025-01-01' },
        { id: 'latest', memory: 'same', created_at: '2026-01-01' },
      ],
    }),
  );
});
let server;
try {
  const plugins = ['pi-security', 'pi-memory-mem0'].map((id) => {
    const version = JSON.parse(readFileSync(resolve('packages', id, 'package.json'))).version;
    const plugin = join(home, id);
    mkdirSync(plugin);
    execFileSync('tar', [
      '-xzf',
      join(resolve(process.argv[3]), 'amaster.ai-' + id + '-' + version + '.tgz'),
      '--strip-components=1',
      '-C',
      plugin,
    ]);
    return plugin;
  });
  mem0.listen(0, '127.0.0.1');
  await once(mem0, 'listening');
  const config = {
    mode: 'self-hosted',
    memoryMode: 'active',
    userId: 'fixture',
    baseUrl: 'http://127.0.0.1:' + mem0.address().port,
  };
  const policy = (kind) =>
    writeFileSync(
      join(agent, 'settings.json'),
      JSON.stringify({
        'pi-memory-mem0': config,
        'pi-security': {
          profile: 'fixture',
          security: {
            profiles: {
              fixture: {
                extends: 'default',
                rules: [
                  {
                    id: 'guard',
                    tools: ['bash'],
                    priority: 999,
                    decision: { kind, reason: 'Check fixture command' },
                  },
                ],
              },
            },
          },
        },
      }),
    );
  policy('ask');
  await api('src/api/v1/testing-register');
  const {
    BACKGROUND_CONTEXT: ctx,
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
  for (const mode of ['reject', 'allow', 'grant', 'revoke', 'dedup-reject', 'dedup-allow']) {
    const dedup = mode.startsWith('dedup');
    const path = join(folder, mode + '.txt');
    const provider = await testModelProvider(
      server,
      {
        workspace: project,
        by: person,
        script: [
          dedup
            ? callAnswer('codemode', {
                code: 'return await tools.pi_memory_mem0__tools__mem0({args:"dedup --apply"})',
              })
            : callAnswer('bash', { command: 'echo checked >> ' + mode + '.txt' }),
          ...(mode === 'grant'
            ? [callAnswer('bash', { command: 'echo checked >> grant.txt' })]
            : []),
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
        let item;
        const deadline = within('approval', c);
        while (!item) {
          const before = inbox.revision.value;
          [item] = (await inbox.actionablePage({ limit: 10 }, c)).rows;
          if (!item) await until(inbox.revision, (v) => v !== before, deadline);
        }
        assert.equal(existsSync(path), false);
        assert.deepEqual(deleted, []);
        if (mode === 'revoke') policy('deny');
        await (await c.get(Request, { request: item.request })).answer(
          {
            answer: dedup
              ? { allow: mode === 'dedup-allow' }
              : {
                  choice:
                    mode === 'grant'
                      ? 'Allow similar for this session'
                      : mode === 'reject'
                        ? 'Deny'
                        : 'Allow once',
                },
          },
          c,
        );
        const view = await until(
          withTicks(feed, 'read').view,
          (v) =>
            v?.entries.some(
              (e) => e.kind === 'pi.assistant' && JSON.stringify(e.model).includes('Finished'),
            ),
          within('answer', c),
        );
        const result = view.entries.findLast((e) => e.kind === 'pi.tool-result').model[0];
        if (dedup) {
          assert.match(JSON.stringify(result), mode === 'dedup-allow' ? /removed 1/ : /cancelled/);
          assert.deepEqual(deleted, mode === 'dedup-allow' ? ['/memories/first'] : []);
          console.log('Verified approval', mode);
          return;
        }
        assert.equal(
          Boolean(result.isError),
          mode !== 'allow' && mode !== 'grant',
          JSON.stringify(result).slice(0, 400),
        );
        if (mode === 'allow') assert.equal(readFileSync(path, 'utf8'), 'checked\n');
        else if (mode === 'grant') assert.equal(readFileSync(path, 'utf8'), 'checked\nchecked\n');
        else assert.equal(existsSync(path), false);
        console.log('Verified approval', mode);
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
