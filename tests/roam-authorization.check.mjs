// After building packages/shared, run with Node 26.15.1:
// node tests/roam-authorization.check.mjs /path/to/node_modules/@earendil-works/pi-roam
// Pass a second argument with packed pi-security, pi-memory-mem0, pi-memory and pi-task-scheduler to exercise the real policies.
// A server-owned worker delivers signed-in answers to suspended tool calls.
import { authorizationPlugins } from './fixtures/roam-authorization.mjs';
import { buildRoamExtension } from '../packages/shared/roam/extension/build.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  globSync,
  watch,
  statSync,
  utimesSync,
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
const selected = process.argv[4];
const cases = {
  'pi-task-scheduler': ['scheduler'],
  'pi-memory': ['dream', 'full'],
  'pi-security': ['deny-second'],
  'pi-memory-mem0': ['scope', 'stale-batch', 'allow-batch', 'interrupted', 'late-delete', 'after-timeout', 'uncertain-batch'],
};
if (selected) assert(Object.hasOwn(cases, selected), selected);
let server;
const deleted = [];
let otherSession;
let holdDelete;
let delayLatest = false;
let finishLateDelete;
const userId = 'fixture:project:' + createHash('sha256').update(folder).digest('hex').slice(0, 12);
let memories = ['first', 'second', 'latest'];
const mem0 = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url.startsWith('/embedded/')) {
    mem0.emit('embedded', req.url, res);
    return;
  }
  if (req.method === 'GET' && req.url.startsWith('/memories/')) {
    const id = req.url.slice('/memories/'.length);
    if (id === 'missing') {
      res.writeHead(404).end('Record not found');
      return;
    }
    res.end(JSON.stringify({ id, user_id: memories.includes(id) ? userId : 'other' }));
    return;
  }
  if (req.method === 'DELETE') {
    deleted.push(req.url);
    if (req.url === '/memories/interrupted') {
      finishLateDelete = () => {
        memories = memories.filter((id) => id !== 'interrupted');
        res.end('{}');
      };
      mem0.emit('dispatched');
      return;
    }
    if (req.url === '/memories/unavailable') {
      res.writeHead(503).end('Storage temporarily unavailable');
      return;
    }
    if (req.url === '/memories/latest') {
      if (!delayLatest) {
        res.writeHead(403).end('No permission');
        return;
      }
      finishLateDelete = () => {
        memories = memories.filter((id) => id !== 'latest');
        res.end('{}');
      };
      return;
    }
    memories = memories.filter((id) => req.url !== '/memories/' + id);
    if (holdDelete && req.url === '/memories/first') {
      holdDelete.resolve(res);
      return;
    }
  }
  const scoped = new URL(req.url, 'http://localhost').searchParams
    .get('user_id')
    ?.startsWith('fixture:project:');
  res.end(
    JSON.stringify({
      results: (scoped ? memories : [...memories, 'foreign']).map((id, i) => ({
        id,
        memory: 'same',
        created_at: 2023 + i + '-01-01',
      })),
    }),
  );
});

async function withMem0Worker(key, run) {
  const { bootstrap, source } = await import(
    pathToFileURL(join(home, 'pi-memory-mem0/dist/roam/program.ts')).href
  );
  const child = spawn(process.execPath, ['--input-type=module', '-e', bootstrap, 'pi-memory-mem0'], {
    cwd: folder,
    timeout: 15000,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (frame) => child.stdin.write(JSON.stringify(frame) + '\n');
  try {
    assert.ok(JSON.parse((await frames.next()).value).ready);
    send({ id: 1, action: 'start', args: [], key, source });
    let ready;
    do {
      ready = JSON.parse((await frames.next()).value);
    } while (ready.warning);
    if (ready.error) throw Error(ready.error);
    assert.ok(ready.tools.some((tool) => tool.name === 'mem0_memory'));
    await run(send, async () => JSON.parse((await frames.next()).value));
  } finally {
    child.kill('SIGKILL');
    await closed;
  }
}

// Stop just this packed Work process after the backend accepted its DELETE.
async function interruptDelete() {
  await withMem0Worker('interrupted', async (send) => {
    const dispatched = once(mem0, 'dispatched', { signal: AbortSignal.timeout(10000) });
    send({
      id: 2,
      action: 'execute',
      args: ['mem0_memory', 'remove', { action: 'delete', memory_id: 'interrupted' }],
    });
    await dispatched;
  });
  // A killed owner cannot refresh its lease. Simulate expiry without a wall-clock sleep.
  const lock = join(agent, 'roam', 'pi-memory-mem0', 'deletions.lock');
  utimesSync(lock, 0, 0);
}

// The packed worker owns the queue, cancellation and deletion lock. Only the SDK
// boundary is controlled so reads and extraction can stay pending across calls.
async function checkEmbedded() {
  const sdkDir = join(home, '.pi', 'roam-packages/node_modules/mem0ai');
  mkdirSync(sdkDir, { recursive: true });
  writeFileSync(
    join(sdkDir, 'package.json'),
    JSON.stringify({ exports: { './oss': './oss.mjs' } }),
  );
  writeFileSync(
    join(sdkDir, 'oss.mjs'),
    `
    export class Memory {
      constructor({llm, embedder}) {
        this.url = llm.config.baseURL || process.env.DEEPSEEK_API_BASE;
        if (embedder.config.model === 'embedding-test')
          this.embeddingUrl = embedder.config.baseURL || embedder.config.url || process.env.OPENAI_BASE_URL;
        if (llm.config.model === 'role-test' && !embedder.config.baseURL.endsWith('/registry'))
          throw Error('Embedder lost its registry URL');
      }
      llm = { generateResponse() {} };
      async getAll() { return []; }
      async add(messages) {
        const text = messages[0].content;
        if (this.embeddingUrl) await fetch(this.embeddingUrl + '/embeddings/' + text);
        await fetch(this.url + '/' + text);
      }
      async get(id) {
        if (id === 'slow') await fetch(this.url + '/read');
        return { id, user_id: 'fixture' };
      }
      async delete(id) { await fetch(this.url + '/delete-' + id); }
    }
  `,
  );
  const config = {
    mode: 'embedded',
    userId: 'fixture',
    userIdScope: 'exact',
    autoRecall: false,
    oss: { disableHistory: true, llm: { provider: 'local' } },
  };
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ 'pi-memory-mem0': config }));
  const incoming = () => once(mem0, 'embedded', { signal: AbortSignal.timeout(5000) });
  const base = 'http://127.0.0.1:' + mem0.address().port + '/embedded/';
  async function capture(key, target, text, embeddingTarget) {
    const request = incoming();
    await withMem0Worker(key, async (send, read) => {
      if (text) {
        send({ id: 2, action: 'input', args: [text, [], []] });
        assert.equal((await read()).id, 2);
        send({ id: 3, action: 'response', args: [{ role: 'assistant', content: 'answer' }] });
      }
      const content = text ?? 'original';
      let [url, response] = await request;
      if (embeddingTarget) {
        assert.equal(url, '/embedded/' + embeddingTarget + '/embeddings/' + content);
        const extraction = incoming();
        response.end();
        [url] = await extraction;
      }
      assert.equal(url, '/embedded/' + target + '/' + content);
    });
  }
  for (const [target, embedder, text] of [
    ['a', 'first', 'original'],
    ['b', 'first', 'other'],
    ['a', 'second', 'changed-embedder'],
    ['a', 'first', null],
  ]) {
    const providers = {
      local: { baseUrl: base + target, apiKey: text ? 'fixture' : 'rotated' },
      openai: { baseUrl: base + embedder },
    };
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers }));
    await capture('same-session', target, text);
  }
  // The same conversation may retry a failed start after the Work file is repaired.
  writeFileSync(join(agent, 'models.json'), '{');
  await assert.rejects(
    withMem0Worker('scope-read', () => assert.fail('invalid config accepted')),
    /Cannot read Work provider configuration/,
  );
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { local: { baseUrl: base + 'a' } } }));
  await withMem0Worker('scope-read', async (send, read) => {
    const remove = (id, memory_id) =>
      send({
        id,
        action: 'execute',
        args: ['mem0_memory', String(id), { action: 'delete', memory_id }],
      });
    const lookup = incoming();
    remove(2, 'slow');
    const [url, held] = await lookup;
    assert.equal(url, '/embedded/a/read');
    send({ cancel: 2 });
    assert.equal((await read()).id, 2);
    const next = incoming();
    remove(3, 'next');
    const [deleted, response] = await next;
    assert.equal(deleted, '/embedded/a/delete-next');
    response.end();
    held.end();
    const result = await read();
    assert.equal(result.id, 3);
    assert.equal(Boolean(result.value.isError), false);
    assert.equal(result.value.content[0].text, 'Deleted memory next.');
  });
  // A pending turn may resume only at its original DeepSeek destination.
  config.oss.llm.provider = 'deepseek';
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ 'pi-memory-mem0': config }));
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { deepseek: { apiKey: 'fixture' } } }));
  for (const [target, text] of [['a', 'original'], ['b', 'second'], ['a', null]]) {
    process.env.DEEPSEEK_API_BASE = base + target;
    await capture('deepseek', target, text);
  }
  config.oss.llm.config = { apiKey: 'explicit', baseURL: base + 'fixed' };
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ 'pi-memory-mem0': config }));
  await capture('explicit', 'fixed', 'original');
  process.env.DEEPSEEK_API_BASE = base + 'b';
  await capture('explicit', 'fixed', null);
  const deepseek = { apiKey: 'fixture', api: 'openai-completions', baseUrl: base + 'registry' };
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { deepseek } }));
  config.oss.embedder = { provider: 'deepseek' };
  config.oss.llm.config = { model: 'role-test', apiKey: 'explicit' };
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ 'pi-memory-mem0': config }));
  for (const [target, text] of [['a', 'original'], ['b', 'second'], ['a', null]]) {
    process.env.DEEPSEEK_API_BASE = base + target;
    await capture('mixed', target, text);
  }
  config.oss.llm.config = { model: 'role-test', baseURL: base + 'fixed' };
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ 'pi-memory-mem0': config }));
  await capture('configured', 'fixed', 'explicit-url');
  config.oss.llm.config.baseURL = 'http://localhost:1/v1';
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ 'pi-memory-mem0': config }));
  await assert.rejects(
    withMem0Worker('conflict', () => assert.fail('cross-origin registry key accepted')),
    /explicit Mem0 key/,
  );
  config.oss.embedder = { provider: 'openai', config: { model: 'embedding-test' } };
  config.oss.llm.config = { apiKey: 'explicit', baseURL: base + 'fixed' };
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ 'pi-memory-mem0': config }));
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { openai: { apiKey: 'fixture' } } }));
  for (const [target, text] of [['a', 'original'], ['b', 'second'], ['a', null]]) {
    process.env.OPENAI_BASE_URL = base + target;
    await capture('openai', 'fixed', text, target);
  }
  delete process.env.OPENAI_BASE_URL;
  rmSync(join(agent, 'models.json'));
  config.oss.embedder.config = { baseURL: 'http://localhost:1/v1' };
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ 'pi-memory-mem0': config }));
  writeFileSync(join(agent, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'fixture' } }));
  await assert.rejects(
    withMem0Worker('missing-origin', () => assert.fail('unverified origin accepted')),
    /explicit Mem0 key/,
  );
  rmSync(join(agent, 'auth.json'));
  delete process.env.DEEPSEEK_API_BASE;
  rmSync(sdkDir, { recursive: true });
  console.log('Verified embedded capture destinations and cancelled scope reads');
}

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
        dreaming: {
          enabled: ['scheduler', 'dream', 'full'].includes(mode),
          minTurnsSinceLastRun: mode === 'full' ? 2 : 1,
          minHoursSinceLastRun: 0,
        },
      },
      'pi-memory-mem0': {
        mode: 'self-hosted',
        memoryMode: 'active',
        userId: 'fixture',
        ...(mode === 'late-delete' && { requestTimeoutMs: 800 }),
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
                        tools: ['scheduler_list', 'memory_add'],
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
    ? (authorizationPlugins[selected] ?? Object.keys(cases)).map(install)
    : [await fixture()];
  if (packs && (!selected || selected === 'pi-memory-mem0')) {
    await checkEmbedded();
    policy();
  }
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

  const modes = packs ? (cases[selected] ?? Object.values(cases).flat()) : ['allow', 'reject', 'grant'];
  for (const mode of modes) {
    deleted.length = 0;
    if (mode !== 'after-timeout') memories = ['first', 'second', 'latest'];
    if (mode === 'scope') memories.push(...Array.from({ length: 998 }, (_, i) => String(i)));
    if (mode === 'interrupted') memories = ['first', 'second', 'interrupted'];
    if (mode === 'uncertain-batch') memories = ['first', 'unavailable', 'kept'];
    // The faux model indexes replies by assistant count. Only the background
    // agent exposes the unnamespaced tool, so only it can perform this write.
    const write = callAnswer('memory_add', {
      target: 'memory',
      content: mode === 'full' ? 'Project uses Node 25.' : 'Project uses Node 24.',
    });
    if (packs) policy(mode === 'deny-second' ? undefined : mode);
    const path = join(folder, mode + '.txt');
    const provider = await testModelProvider(
      server,
      {
        workspace: project,
        by: person,
        script:
          mode === 'scope'
            ? [
                callAnswer('codemode', {
                  code: 'return await tools.pi_memory_mem0__tools__mem0({args:"delete foreign"})',
                }),
                callAnswer('codemode', {
                  code: 'return await tools.pi_memory_mem0__tools__mem0_memory({action:"delete", memory_id:"foreign"})',
                }),
                callAnswer('codemode', {
                  code: 'return await tools.pi_memory_mem0__tools__mem0_memory({action:"delete", memory_id:"first"})',
                }),
                callAnswer('codemode', {
                  code: 'return await tools.pi_memory_mem0__tools__mem0({args:"delete second"})',
                }),
                callAnswer('codemode', {
                  code: 'return await tools.pi_memory_mem0__tools__mem0_memory({action:"delete", memory_id:"missing"})',
                }),
                callAnswer('codemode', {
                  code: 'return await tools.pi_memory_mem0__tools__mem0({args:"delete latest"})',
                }),
                'Scope checked',
                callAnswer('codemode', {
                  code: 'return await tools.pi_memory_mem0__tools__mem0_memory({action:"delete", memory_id:"latest"})',
                }),
                callAnswer('codemode', {
                  code: 'return await tools.pi_memory_mem0__tools__mem0({args:"delete latest"})',
                }),
                'Concurrent check done',
                callAnswer('codemode', {
                  code: 'return await tools.pi_memory_mem0__tools__mem0_memory({action:"delete", memory_id:"latest"})',
                }),
                'Delete timed out',
              ]
            : mode === 'scheduler'
              ? [
                  write,
                  callAnswer('codemode', {
                    code: 'await tools.pi_task_scheduler__tools__scheduler_list({}); const {task}=await tools.pi_task_scheduler__tools__scheduler_create({type:"once",schedule:"+30m",prompt:"Scheduled check"}); return await tools.pi_task_scheduler__tools__scheduler_run_now({taskId:task.id})',
                  }),
                  'Scheduled',
                  callAnswer('codemode', {
                    code: 'return await tools.pi_task_scheduler__tools__scheduler_list({})',
                  }),
                  'Checked policy',
                  'Followup reply',
                ]
              : mode === 'dream' || mode === 'full'
                ? [write, 'First reply', 'Next reply', 'Last reply']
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
      if (mode === 'scope') {
        otherSession = { session, conversation };
        await withTicks(feed, 'send').submit(
          { parts: ['Check delete scope'], whenBusy: 'steer', requestId: uuidv7() },
          c,
        );
        const view = await until(
          withTicks(feed, 'read').view,
          (v) =>
            v?.entries.some(
              (e) => e.kind === 'pi.assistant' && JSON.stringify(e.model).includes('Scope checked'),
            ),
          within('delete scope', c),
        );
        const results = view.entries
          .filter((e) => e.kind === 'pi.tool-result')
          .map((e) => e.model[0]);
        assert.deepEqual(deleted, ['/memories/first', '/memories/second', '/memories/latest']);
        assert.deepEqual(results.map((r) => r.details.calls[0].status), [
          'error', 'error', 'ok', 'ok', 'error', 'error',
        ]);
        for (const result of results.slice(0, 2))
          assert.match(JSON.stringify(result), /configured memory scope/);
        assert.match(JSON.stringify(results[4]), /deletion did not start/i);
        assert.match(JSON.stringify(results[4]), /Record not found/);
        assert.match(JSON.stringify(results[5]), /403|No permission/);
        assert.equal(memories.length, 999);
        assert(!memories.includes('first') && !memories.includes('second'));
        console.log('Verified scoped Mem0 deletion through both Roam entry points');
        return;
      }
      if (mode === 'scheduler') {
        // Failed jobs leave no checkpoint. Wait for the lock release of each
        // pass, including the first request's empty history.
        const submit = async (text, count) => {
          const releases = new Set();
          const watcher = watch(agent, (_, name) => {
            if (name === 'memories.lock' && !existsSync(join(agent, name)))
              releases.add(statSync(agent, { bigint: true }).mtimeNs);
          });
          try {
            await withTicks(feed, 'send').submit(
              { parts: [text], whenBusy: 'steer', requestId: uuidv7() },
              c,
            );
            const deadline = AbortSignal.timeout(15000);
            while (releases.size < count) {
              deadline.throwIfAborted();
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            assert.equal(existsSync(join(agent, 'memories', 'MEMORY.md')), false);
          } finally {
            watcher.close();
          }
        };
        await submit('Schedule a check', 2);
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
        assert.equal(results.length, 3);
        assert.equal(results[1].model[0].isError, false);
        assert.match(JSON.stringify(results.at(-1)?.model), /Scheduled list denied/);
        await submit('Followup', 1);
        await until(
          withTicks(feed, 'read').view,
          (v) =>
            v?.entries.some(
              (e) =>
                e.kind === 'pi.assistant' && JSON.stringify(e.model).includes('Followup reply'),
            ),
          within('follow-up', c),
        );
        console.log('Verified scheduled tool policy and background memory writes');
        return;
      }
      if (mode === 'dream' || mode === 'full') {
        const cli = join(agent, 'memories', 'dreaming-state.json');
        mkdirSync(join(agent, 'memories'), { recursive: true });
        let original = '{invalid';
        if (mode === 'full') {
          const { SessionManager } = await import(
            '../packages/pi-memory/node_modules/@earendil-works/pi-coding-agent/dist/index.js'
          );
          const file = SessionManager.create(folder, join(agent, 'sessions', 'fixture'));
          file.appendMessage({ role: 'user', content: 'One CLI turn', timestamp: 1 });
          file.appendMessage({
            role: 'assistant',
            content: [{ type: 'text', text: 'Done' }],
            provider: 'fixture',
            model: 'test',
            timestamp: 2,
          });
          original = JSON.stringify({
            lastConsolidatedAt: null,
            lastSessionCount: 0,
            pendingRoam: Object.fromEntries(
              Array.from({ length: 32 }, (_, i) => [
                String(i).padStart(64, '0'),
                { lastConsolidatedAt: new Date().toISOString(), lastSessionCount: 1 },
              ]),
            ),
          });
        }
        writeFileSync(cli, original);
        const checkpoints = () =>
          globSync('*/dreaming-state.json', { cwd: join(agent, 'roam/pi-memory') });
        const existing = new Set(checkpoints());
        const state = () => checkpoints().filter((path) => !existing.has(path));
        for (const part of mode === 'full' ? ['First', 'Next', 'Last'] : ['First', 'Next']) {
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
        assert.equal(saved.lastSessionCount, mode === 'full' ? 2 : 1);
        assert.match(
          readFileSync(join(agent, 'memories', 'MEMORY.md'), 'utf8'),
          mode === 'full' ? /Project uses Node 25/ : /Project uses Node 24/,
        );
        assert.ok(Number.isFinite(Date.parse(saved.lastConsolidatedAt)));
        assert.equal(readFileSync(cli, 'utf8'), original);
        console.log('Verified independent Roam progress', mode);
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
        if (mode === 'stale-batch') memories.pop();
        if (mode === 'allow-batch') holdDelete = Promise.withResolvers();
        async function runOtherSession(reply) {
          const other = await c.get(AgentConversation, otherSession);
          await withTicks(other, 'send').submit(
            { parts: ['Try another delete'], whenBusy: 'steer', requestId: uuidv7() },
            c,
          );
          const observed = await until(
            withTicks(other, 'read').view,
            (v) => v?.entries.some(
              (e) => e.kind === 'pi.assistant' && JSON.stringify(e.model).includes(reply),
            ),
            within('concurrent deletion', c),
          );
          return observed.entries.filter((e) => e.kind === 'pi.tool-result').map((e) => e.model[0]);
        }
        if (mode === 'interrupted') await interruptDelete();
        if (mode === 'late-delete') {
          // The other worker stops waiting, but the backend can still commit its DELETE.
          delayLatest = true;
          const attempt = (await runOtherSession('Delete timed out')).at(-1);
          assert.equal(attempt.details.calls[0].status, 'error');
          assert.match(JSON.stringify(attempt), /timed out|timeout/i);
          assert.match(JSON.stringify(attempt), /outcome is unknown/i);
          assert.deepEqual(deleted, ['/memories/latest']);
        }
        await (await c.get(Request, { request: item.request })).answer(
          {
            answer:
              mode === 'grant'
                ? { choice: 'Allow similar for this session' }
                : { allow: !!packs || mode === 'allow' },
          },
          c,
        );
        if (mode === 'allow-batch') {
          // The batch already reread the survivor. Try removing it through both
          // public entry points from a second conversation before the first DELETE returns.
          const response = await Promise.race([holdDelete.promise, premature()]);
          try {
            const attempts = (await runOtherSession('Concurrent check done')).slice(-2);
            assert.deepEqual(deleted, ['/memories/first']);
            assert.equal(attempts.length, 2);
            for (const attempt of attempts) {
              assert.equal(attempt.details.calls[0].status, 'error');
              assert.match(JSON.stringify(attempt), /deletion in progress/i);
            }
          } finally {
            holdDelete = undefined;
            response.setHeader('content-type', 'application/json');
            response.end('{}');
          }
        }
        const view = await finished;
        const result = view.entries.findLast((e) => e.kind === 'pi.tool-result').model[0];

        if (packs) {
          if (mode === 'uncertain-batch') {
            assert.equal(result.details.calls[0].status, 'error');
            assert.deepEqual(memories, ['unavailable', 'kept']);
            assert.match(JSON.stringify(result), /outcome.*unknown/i);
            assert.match(JSON.stringify(result), /Storage temporarily unavailable/);
            console.log('Verified partial dedup retains the original cause and reports uncertainty');
            return;
          }
          if (mode === 'late-delete' || mode === 'interrupted') {
            finishLateDelete();
            assert.deepEqual(memories, ['first', 'second']);
            assert.deepEqual(deleted, [mode === 'interrupted' ? '/memories/interrupted' : '/memories/latest']);
            assert.equal(result.details.calls[0].status, 'error');
            assert.match(JSON.stringify(result), /unconfirmed/i);
            assert.ok(globSync(join(agent, 'roam', 'pi-memory-mem0', 'deletions', '*')).length > 0);
            console.log('Verified Mem0 survivor protection', mode);
            return;
          }
          if (mode === 'after-timeout') {
            assert.deepEqual(deleted, ['/memories/first']);
            assert.deepEqual(memories, ['second']);
            assert.equal(result.details.calls[0].status, 'ok');
            console.log('Verified cleanup resumes with a confirmed survivor');
            return;
          }
          if (mode === 'stale-batch') {
            assert.deepEqual(deleted, []);
            assert.match(JSON.stringify(result), /dedup.*changed/i);
            console.log('Verified no Mem0 deletion after survivor removal');
            return;
          }
          const denied = mode === 'deny-second';
          assert.deepEqual(deleted, denied ? [] : ['/memories/first', '/memories/second']);
          assert.match(JSON.stringify(result), denied ? /tool_call_blocked/ : /removed 2/);
          if (!denied) assert.deepEqual(memories, ['latest']);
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
