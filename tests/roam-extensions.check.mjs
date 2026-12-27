// Run with the Roam SDK's Node and the directory of tarballs produced by pnpm pack.
// The server, SDK, machine, work folder, settings and stores are local to this test.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkCliEntries } from './fixtures/roam-cases/entries.mjs';
import { checkStartup } from './fixtures/roam-cases/startup.mjs';
import { checkLifecycle } from './fixtures/roam-cases/lifecycle.mjs';
import { benchmark } from './fixtures/roam-cases/benchmark.mjs';
import { checkScheduler } from './fixtures/roam-cases/scheduler.mjs';
import { checkGoal } from './fixtures/roam-cases/goal.mjs';
import { checkCliDesktop, installDriver } from './fixtures/roam-cases/desktop.mjs';
import { checkMem0 } from './fixtures/roam-cases/mem0.mjs';
import { add, read, checks, commands, comparePaired } from './fixtures/roam-cases/paired.mjs';
import { extensionPackageNames } from './fixtures/extension-packages.ts';

const [sdk, tarballs] = process.argv.slice(2, 4).map((path) => realpathSync(path));
assert(sdk && tarballs, 'Expected the Pi Roam SDK path and the packed artifacts directory');
const nativeDriver = process.argv.includes('--native');
const nativeChecks = nativeDriver || process.argv.includes('--native-browser')
  ? [
      ['browser_new_page', { url: 'about:blank#pi-local-e2e' }, /pi-local-e2e/],
      ['browser_list_pages', {}, /pi-local-e2e/],
      ['browser_take_screenshot', { format: 'png' }, /iVBORw0KGgo/],
      ...(nativeDriver ? [['computer_use_list_apps', {}, /pid|applications|apps/i]] : []),
    ]
  : [];
const home = realpathSync(mkdtempSync(join(tmpdir(), 'pi-roam-pack-')));
const remote = process.argv.includes('--remote');
const target = remote ? join(home, 'target') : home;
const visibleFolder = join(home, 'work');
const agent = join(target, '.pi', 'agent');
const modules = join(home, 'packages');
const work = join(target, 'work');
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const source = resolve(import.meta.dirname, '../packages');
const file = (path) => pathToFileURL(path).href;
let recalls = 0;
const captures = [];
async function expectCapture(after, text, input = 'fixture.txt') {
  const deadline = AbortSignal.timeout(8000);
  while (
    !captures
      .slice(after)
      .some((messages) => messages[0]?.content.includes(input) && messages[1]?.content === text)
  ) {
    if (deadline.aborted) assert.fail('Missing Mem0 capture for ' + text);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const contracts = process.argv.includes('--contracts');
let failSearch = false;
let imageTrace = false;
let cliGoalTrace = false;
let toolTrace = false;
const mem0 = createServer((req, res) => {
  if (req.url === '/v1/traces') {
    const chunks = [];
    req.on('data', (part) => chunks.push(part));
    req.on('end', () => {
      const data = Buffer.concat(chunks);
      if (contracts && data.includes('langfuse.trace.input')) {
        for (const resource of JSON.parse(data).resourceSpans)
          for (const scope of resource.scopeSpans)
            for (const span of scope.spans) {
              const value = span.attributes.find((a) => a.key === 'langfuse.trace.input')?.value
                .stringValue;
              if (value?.includes('[image image/png, binary omitted]')) imageTrace = true;
            }
      }
      if (data.includes('langfuse.observation.metadata.producer') && data.includes('pi-goal'))
        cliGoalTrace = true;
      if (data.includes('Tool LLM Usage [pi-goal]')) toolTrace = true;
      res.end('{}');
    });
    return;
  }
  if (failSearch && req.url === '/search') {
    res.statusCode = 503;
    return res.end('Fixture search unavailable ' + '界'.repeat(18000));
  }
  if (req.url === '/search') recalls++;
  if (req.url === '/memories' && req.method === 'POST') {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      captures.push(JSON.parse(body).messages);
      // Accept the entire write but withhold the acknowledgement until the client aborts.
      if (captures.at(-1)[0]?.content === 'timed write') return;
      res.setHeader('content-type', 'application/json');
      if (captures.at(-1)[1]?.content === 'unavailable capture') {
        res.statusCode = 503;
        return res.end('private capture response');
      }
      if (captures.at(-1)[1]?.content === 'second capture') return res.end('{"status":"FAILED"}');
      if (captures.at(-1)[1]?.content === 'pending archive') return res.end('{}');
      res.end(JSON.stringify({ results: [{ id: 'captured', memory: 'Fixture memory via Mem0' }] }));
    });
    return;
  }

  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ results: [{ id: 'one', memory: 'Fixture memory via Mem0' }] }));
});
let server, harness;
try {
  for (const key of Object.keys(process.env))
    if (!['PATH', 'TMPDIR', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'LANG'].includes(key))
      delete process.env[key];
  Object.assign(process.env, {
    CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1',
    CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1',
    HOME: home,
    USERPROFILE: home,
    FIXTURE_WORK_TOKEN: crypto.randomUUID(),
    PI_CODING_AGENT_DIR: agent,
    PI_AGENT_HOME: agent,
  });
  mkdirSync(join(work, '.pi'), { recursive: true });
  mkdirSync(agent, { recursive: true });
  const cli = realpathSync(join(source, 'pi-goal/node_modules/@earendil-works/pi-coding-agent'));

  const plugins = extensionPackageNames.map((id) => {
    const root = join(source, id);
    const manifest = json(join(root, 'package.json'));
    const dest = join(modules, manifest.name);
    mkdirSync(dest, { recursive: true });
    const archive = join(
      tarballs,
      manifest.name.slice(1).replace('/', '-') + '-' + manifest.version + '.tgz',
    );
    execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', dest]);
    // Exercise the packed code with the workspace's installed external dependencies.
    symlinkSync(join(root, 'node_modules'), join(dest, 'node_modules'), 'junction');
    const packed = json(join(dest, 'package.json'));
    assert.equal(packed.name, manifest.name);
    const [entry] = packed.chord.plugins;
    const plugin = json(join(dest, entry, 'plugin.json'));
    assert.equal(plugin.name, id);
    assert.equal(plugin.version, packed.version);
    for (const name of [...packed.pi.extensions, entry + '/worker.ts', entry + '/server.ts'])
      realpathSync(join(dest, name));
    return dest;
  });
  mem0.listen(0, '127.0.0.1');
  await once(mem0, 'listening');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  process.env.PATH = bin + delimiter + process.env.PATH;
  for (const [name, pkg, skills] of [
    ['lark-cli', '@larksuite/cli', 'skills'],
    ['wecom-cli', '@wecom/cli', 'skills'],
    ['dws', 'dingtalk-workspace-cli', 'skills/multi'],
  ]) {
    const dir = join(home, 'node_modules', pkg);
    const skill = join(dir, skills, name + '-fixture');
    mkdirSync(dir, { recursive: true });
    if ((!remote && !contracts) || name === 'dws') {
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, 'SKILL.md'), '---\ndescription: Fixture skill\n---\n');
    }
    writeFileSync(
      join(dir, name),
      `#!/bin/sh
case "$*" in
  "auth login --yes")
    test "$DWS_CLIENT_ID" = fixture && test "$DWS_CLIENT_SECRET" = fixture || exit 1
    touch "$HOME/dws-login" ;;
  "auth show --status")
    touch "$HOME/wecom-status"
    test ! -f "$HOME/signed-out" && echo authorized ;;
  *) echo 1.0.0 ;;
esac
`,
      { mode: 0o700 },
    );
    symlinkSync(join(dir, name), join(bin, name));
  }
  writeFileSync(
    join(bin, 'multica'),
    `#!/bin/sh
case "$1 $2" in
  "issue list") echo '[{"id":"PI-17","title":"Check parity","status":"todo"}]' ;;
  "issue get") if [ "$3" = "FAIL-1" ]; then echo "fixture offline" >&2; exit 9; fi
    echo '{"id":"PI-17","title":"Check parity","status":"todo"}' ;;
  "daemon start"|"login --token"|"--version ") echo ok ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  function seedOffice(root) {
    mkdirSync(join(root, '.lark-cli'), { recursive: true });
    writeFileSync(
      join(root, '.lark-cli/config.json'),
      JSON.stringify({
        apps: [
          { appId: 'other', users: [] },
          { appId: 'fixture', users: [{ id: 'existing' }] },
        ],
        locale: 'en',
      }),
    );
  }
  function checkOffice(root) {
    assert(existsSync(join(root, 'dws-login')), 'DingTalk did not sign in');
    assert(existsSync(join(root, 'wecom-status')), 'WeCom did not check auth');
    const config = json(join(root, '.lark-cli/config.json'));
    assert.equal(config.currentApp, 'fixture');
    assert.equal(config.locale, 'en', 'Lark discarded unrelated configuration');
    assert(config.apps.some((app) => app.appId === 'other'));
    const app = config.apps.find((app) => app.appId === 'fixture');
    assert.equal(app.brand, 'feishu');
    assert.deepEqual(app.users, [{ id: 'existing' }]);
  }
  seedOffice(home);
  const denyRemove = {
    profile: 'fixture',
    security: {
      profiles: {
        fixture: {
          extends: 'default',
          rules: [
            {
              id: 'deny-remove',
              tools: ['memory_remove'],
              priority: 900,
              decision: { kind: 'deny', reason: 'Fixture policy' },
            },
          ],
        },
      },
    },
  };
  const settings = {
    ...(nativeChecks.length ? {
      'pi-browser-use': {
        headless: true, isolated: true, experimentalPageIdRouting: false,
        visionModel: { provider: 'fixture', model: 'legacy' },
      },
      'pi-computer-use': { visionModel: { provider: 'fixture', model: 'legacy' } },
    } : {}),
    'pi-channels': {
      adapters: { sink: { type: 'webhook', url: 'https://example.invalid/fixture' } },
    },
    'pi-telemetry': {
      includePayloads: contracts,
      otel: { enabled: true, endpoint: 'http://127.0.0.1:' + mem0.address().port, flushAt: 1 },
    },
    'pi-memory': { dreaming: { enabled: false } },
    'pi-dingtalk': { clientId: 'fixture', clientSecret: 'fixture' },
    'pi-lark': { appId: 'fixture', appSecret: 'fixture' },
    'pi-wecom': { botId: 'fixture', botSecret: 'fixture' },
    'pi-memory-mem0': {
      mode: 'self-hosted',
      memoryMode: 'active',
      autoRecall: true,
      recallFrequency: 'session',
      autoCapture: true,
      userId: 'fixture',
      baseUrl: 'http://127.0.0.1:' + mem0.address().port,
    },
    'pi-web-access': { fetch: { provider: 'local' } },
    'pi-teamwork': { enabled: true, multica: { token: 'fixture' } },
  };
  const cliChecks = [...checks];
  if (contracts) {
    settings['pi-memory-mem0'].requestTimeoutMs = 500;
    cliChecks.push([
      'pi-memory-mem0',
      'mem0_memory',
      { action: 'add', content: 'timed write' },
      /write outcome is unknown.*Inspect stored memories before retrying/,
      true,
    ]);
  }
  const driver = contracts && installDriver(home);
  if (driver) settings['pi-computer-use'] = { mode: 'path', binaryPath: driver };
  const save = () => writeFileSync(join(agent, 'settings.json'), JSON.stringify(settings));
  save();
  writeFileSync(
    join(work, '.pi/settings.json'),
    JSON.stringify({ 'pi-security': { enabled: false } }),
  );
  const ai = await import(
    file(join(source, 'pi-goal/node_modules/@earendil-works/pi-ai/dist/providers/faux.js'))
  );
  const scripted = ai.fauxProvider();
  const {
    ModelRuntime,
    createAgentSession,
    DefaultResourceLoader,
    SessionManager,
    SettingsManager,
  } = await import(file(join(cli, 'dist/index.js')));
  settings['pi-goal'] = {
    model: { provider: scripted.getModel().provider, model: scripted.getModel().id },
  };
  save();
  const settingsManager = SettingsManager.inMemory();
  settingsManager.setProjectTrusted(false);
  const cliDir = join(home, 'cli');
  mkdirSync(cliDir);
  const factories = await Promise.all(
    plugins.flatMap((root) =>
      json(join(root, 'package.json')).pi.extensions.map(
        async (entry) => (await import(file(join(root, entry)))).default,
      ),
    ),
  );
  // A 9 MiB PNG crosses the normal 12 MiB JSON frame limit after Base64 encoding.
  const api = (path) => import(file(join(sdk, 'dist', path + '.js')));
  const { FAUX_IMAGE } = await api('src/api/v1/testing/faux-model-provider/contract');
  const upload = { type: 'image', mimeType: 'image/png', data: FAUX_IMAGE };
  const digest = createHash('sha256').update(FAUX_IMAGE, 'base64').digest('hex').slice(0, 16);
  const uploaded = join(work, '.pi', 'uploads', digest + '.png');
  const png = Buffer.alloc(9 * 1024 * 1024);
  readFileSync(join(source, 'pi-attachments/preview.png')).copy(png);
  const largeImage = png.toString('base64');
  writeFileSync(join(work, 'large.png'), largeImage, 'base64');
  writeFileSync(join(work, 'fixture.txt'), 'Roam attachment integration fixture');
  const resourceLoader = new DefaultResourceLoader({
    cwd: work,
    agentDir: agent,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    extensionFactories: factories,
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
  modelRuntime.registerNativeProvider(scripted.provider);
  const { session } = await createAgentSession({
    modelRuntime,
    model: scripted.getModel(),
    cwd: work,
    agentDir: agent,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(work),
  });
  let expected;
  const replies = new Map();
  const toolResults = [];
  let activated;
  const verified = new Set();
  try {
    process.env.PI_AGENT_HOME = cliDir;
    await session.bindExtensions({ mode: 'rpc' });
    const runner = session.extensionRunner;
    const cliRecalls = recalls;
    let first;
    scripted.setResponses([
      (input) => {
        first = JSON.stringify(input);
        return ai.fauxAssistantMessage('CLI turn');
      },
    ]);
    await session.prompt('Check @fixture.txt');
    assert.match(first, /Roam attachment integration fixture/);
    assert.match(first, /Fixture memory via Mem0/);
    assert.match(first, /teamwork-guidance/);
    assert.equal(recalls, cliRecalls + 1);
    await expectCapture(0, 'CLI turn');
    checkOffice(home);
    const skills = await runner.emitResourcesDiscover(work, 'startup');
    for (const name of [
      ...(remote || contracts ? ['pi-lark/skills', 'pi-wecom/skills'] : ['@larksuite/cli', '@wecom/cli']),
      'dingtalk-workspace-cli',
    ])
      assert(
        skills.skillPaths.some((item) => item.path.includes(name)),
        name,
      );
    if (nativeChecks.length) {
      const names = session.getAllTools().map((tool) => tool.name);
      for (const name of ['browser_analyze_screenshot', 'computer_use_analyze_screenshot'])
        assert(!names.includes(name), name);
    }
    const initialTools = new Set(session.getActiveToolNames());
    const executed = [];
    const unsubscribe = session.subscribe((event) => {
      if (event.type === 'tool_execution_end') executed.push(event);
    });
    scripted.setResponses([
      ...cliChecks.map(([, name, args]) =>
        ai.fauxAssistantMessage(ai.fauxToolCall(name, args), { stopReason: 'toolUse' }),
      ),
      ai.fauxAssistantMessage('completed'),
    ]);
    await session.prompt('Exercise the fixture tools');
    unsubscribe();
    activated = session
      .getActiveToolNames()
      .filter((name) => !initialTools.has(name) && /^(browser_|computer_use_)/.test(name))
      .sort();
    for (const prefix of ['browser_', 'computer_use_'])
      assert(
        activated.some((name) => name.startsWith(prefix)),
        prefix + ' group never became available',
      );
    assert.equal(executed.length, cliChecks.length, JSON.stringify(executed.map((e) => e.toolName)));
    for (const [i, [, name, , pattern, error = false]] of cliChecks.entries()) {
      const event = executed[i];
      assert.equal(event.toolName, name);
      assert.equal(event.isError, error, JSON.stringify(event.result).slice(0, 280));
      const value = event.result.structuredContent ?? event.result.details ?? event.result.content;
      assert.match(JSON.stringify(value), pattern, name + JSON.stringify(value).slice(0, 200));
      if (name === 'memory_read') expected = value;
      toolResults.push(
        name === 'video_capabilities' || name === 'image_generate' || name === 'video_generate'
          ? { ...value, message: event.result.content[0].text }
          : value,
      );
    }
    for (const [name, args, pattern] of nativeChecks) {
      const events = [];
      const stop = session.subscribe((e) => {
        if (e.type === 'tool_execution_end') events.push(e);
      });
      scripted.setResponses([
        ai.fauxAssistantMessage(ai.fauxToolCall(name, args), { stopReason: 'toolUse' }),
        ai.fauxAssistantMessage('done'),
      ]);
      try {
        await session.prompt('Test local driver');
      } finally {
        stop();
      }
      assert.equal(events.length, 1, name);
      const [end] = events;
      assert.equal(end.toolName, name);
      assert.equal(end.isError, false, name);
      assert(pattern.test(JSON.stringify(end.result.content)), name);
    }
    assert.deepEqual(expected.entries, [add.content]);
    for (const [name, args] of commands) {
      const context = runner.createCommandContext();
      const messages = [];
      await runner.getCommand(name).handler(args, {
        ...context,
        ui: { ...context.ui, notify: (text) => messages.push(text) },
      });
      assert(messages.length, name);
      replies.set(name + args, messages.join('\n'));
    }
    settings['pi-security'] = denyRemove;
    save();
    const denied = [];
    const off = session.subscribe((event) => {
      if (event.type === 'tool_execution_end') denied.push(event);
    });
    scripted.setResponses([
      ai.fauxAssistantMessage(ai.fauxToolCall('memory_remove', { ...read, oldText: add.content }), {
        stopReason: 'toolUse',
      }),
      ai.fauxAssistantMessage(ai.fauxToolCall('memory_read', read), { stopReason: 'toolUse' }),
      ai.fauxAssistantMessage('done'),
    ]);
    await session.prompt('remove');
    off();
    assert.equal(denied[0]?.isError, true);
    assert.match(JSON.stringify(denied[0].result), /Fixture policy/);
    assert.deepEqual(denied[1]?.result.structuredContent, expected);
    // /goal queues its own agent run after the command returns.
    let evaluation;
    scripted.setResponses([
      ai.fauxAssistantMessage('Checked the fixture'),
      (input) => {
        evaluation = JSON.stringify(input.messages);
        return ai.fauxAssistantMessage('{"ok":true,"reason":"fixture checked"}');
      },
    ]);
    await session.prompt('/goal Check the machine fixture');
    const goalTimeout = AbortSignal.timeout(6000);
    while (!evaluation && !goalTimeout.aborted)
      await new Promise((resolve) => setTimeout(resolve, 25));
    await session.waitForIdle();
    assert.match(evaluation, /Has the condition been satisfied/);
    assert.match(evaluation, /Checked the fixture/);
    await session.prompt('/telemetry flush');
    assert(cliGoalTrace, 'CLI goal evaluation missing from OTLP');
    toolTrace = false;
    delete settings['pi-security'];
    delete settings['pi-goal'];
    save();
    if (contracts) {
      await checkCliDesktop(session, scripted, ai, driver);
      await assert.rejects(
        runner.getCommand('mem0').handler('add timed write', runner.createCommandContext()),
        /write outcome is unknown.*Inspect stored memories before retrying/,
      );
      const notices = [];
      await runner.getCommand('memory').handler('replace memory absent -> new', {
        ...runner.createCommandContext(),
        ui: { notify: (text, level) => notices.push({ text, level }) },
      });
      assert.equal(notices[0].level, 'warning');
      assert.match(notices[0].text, /Failed/);
      scripted.setResponses([ai.fauxAssistantMessage('image checked')]);
      await session.prompt('trace image', { images: [upload] });
      assert.equal(readFileSync(uploaded, 'base64'), FAUX_IMAGE);
      rmSync(uploaded); // Roam must recreate the upload independently.
      await session.prompt('/telemetry flush');
    }
    const large = await runner.emitInput('Inspect @large.png', undefined, 'rpc');
    assert(large.images?.[0].data === largeImage);
    await runner.emit({ type: 'session_shutdown', reason: 'quit' });
  } finally {
    session.dispose();
    process.env.PI_AGENT_HOME = agent;
  }
  if (contracts) {
    assert(imageTrace, 'CLI trace must mark an omitted image');
    imageTrace = false;
  }
  // Only the declared Roam facets are installed. No CLI extension, peers or SDK on the Work machine.
  for (const root of plugins) {
    rmSync(join(root, 'node_modules'));
    const manifest = json(join(root, 'package.json'));
    const [facet] = manifest.chord.plugins;
    // Only application dependencies such as the browser binary and the native
    // computer-use driver. Do not link any CLI peers or another plugin copy.
    for (const name of Object.keys({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
    })) {
      if (name.startsWith('@earendil-works/') || name === '@amaster.ai/pi-shared') continue;
      const from = join(source, manifest.name.split('/').at(-1), 'node_modules', name);
      if (!existsSync(from)) continue;
      const to = join(root, 'node_modules', name);
      mkdirSync(dirname(to), { recursive: true });
      symlinkSync(from, to, 'junction');
    }
    assert(!existsSync(join(root, 'node_modules/@earendil-works/pi-coding-agent')));
    if (facet === 'dist/roam') {
      const worker = readFileSync(join(root, facet, 'pool.ts'), 'utf8');
      assert.match(worker, /MachineProcesses/);
      assert.doesNotMatch(worker, /ThisDevice|ExtensionProcess/);
    }
  }
  // Only native driver packages belong on the target. The extensions stay on the server.
  const native = join(target, '.pi', 'roam-packages', 'node_modules');
  for (const [id, name] of [
    ['pi-browser-use', 'chrome-devtools-mcp'],
    [
      'pi-computer-use',
      `@amaster.ai/pi-computer-use-cua-driver-${process.platform === 'darwin' ? 'darwin-universal' : process.platform + '-' + process.arch}`,
    ],
  ]) {
    const dep = join(source, id, 'node_modules', name);
    if (existsSync(dep)) {
      mkdirSync(dirname(join(native, name)), { recursive: true });
      symlinkSync(dep, join(native, name), 'junction');
    }
  }
  if (contracts) {
    const shared = join(home, 'node_modules/@amaster.ai/pi-shared');
    mkdirSync(dirname(shared), { recursive: true });
    symlinkSync(join(source, 'shared'), shared, 'junction');
    try {
      checkCliEntries(cli, modules, work);
    } finally {
      rmSync(shared);
    }
  }
  const fixture = join(source, '../tests/fixtures/roam-machine');
  if (remote) {
    process.env.FIXTURE_HOME = target;
    mkdirSync(visibleFolder, { recursive: true });
    writeFileSync(join(visibleFolder, 'fixture.txt'), 'Wrong machine');
    process.env.PI_AGENT_HOME = process.env.PI_CODING_AGENT_DIR = join(home, '.pi', 'agent');
    mkdirSync(process.env.PI_AGENT_HOME, { recursive: true });
    writeFileSync(
      join(process.env.PI_AGENT_HOME, 'settings.json'),
      JSON.stringify({ 'pi-teamwork': { enabled: false } }),
    );
  }
  for (const name of ['wecom-status', 'dws-login']) rmSync(join(home, name));
  seedOffice(target);
  await api('src/api/v1/testing-register');
  const { BACKGROUND_CONTEXT: ctx, until } = await api('src/api/v1/index');
  const { ThisDevice } = await api('plugins/environments/contract');
  const { OneThing } = await api('src/api/v1/server');
  const { testServer, testHarness, TEST_MODEL_PROVIDER, ids, within } =
    await api('src/api/v1/testing');
  const { fauxAssistantMessage, fauxText, fauxToolCall } = await api('src/api/v1/worker');
  const locations = process.argv.includes('--many') ? 18 : 0;
  const startup = process.argv.includes('--startup');
  const active = startup
    ? plugins.filter((p) => /pi-(channels|wecom|lark)$/.test(p))
    : locations
      ? plugins.filter((p) => /pi-(task-scheduler|channels)$/.test(p))
      : remote
        ? [...plugins, fixture]
        : plugins;
  const started = performance.now();
  server = await testServer({ plugins: [...active, TEST_MODEL_PROVIDER] }, ctx);
  try {
    const machine = await server.host.root(
      async (c) =>
        until(
          (await c.get(OneThing, { kind: remote ? 'fixture-machine.target' : ThisDevice.name }))
            .thing,
          (x) => x !== '',
          within('device', c),
        ),
      ctx,
    );
    harness = await testHarness(
      server,
      {
        plugins: [
          ...active,
          join(sdk, 'plugins/environments'),
          join(sdk, 'plugins/providers'),
          join(sdk, 'plugins/mentions'),
        ],
        location: { machine, folder: ids.folder(visibleFolder) },
      },
      ctx,
    );
    const { SessionSettings } = await api('plugins/harness/contract.worker');
    const { provider, model } = await harness.host.root(
      async (c) => (await harness.host.registry(SessionSettings, c)).value.model,
      ctx,
    );
    settings['pi-goal'] = { model: { provider, model } };
    save();
    const respond = (code, extra = []) =>
      harness.respond([
        fauxAssistantMessage([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxText('ok')]),
        ...extra,
      ]);
    async function run(code, extra = []) {
      respond(code, extra);
      assert.equal((await harness.ask('test', ctx)).status, 'done');
      const result = harness.results().at(-1);
      assert.equal(result.tool, 'codemode');
      assert.equal(result.isError, false, result.text);
      return JSON.parse(result.text.split('Output:\n').at(-1));
    }
    const call = (name, args = {}) =>
      run('return await tools.' + name + '(' + JSON.stringify(args) + ')');

    if (startup) {
      await checkStartup({
        harness, ctx, home, source, settings, save, provider, model, fauxAssistantMessage, fauxText,
      });
    } else if (contracts) {
      failSearch = true;
      const search = await call('pi_memory_mem0__tools__mem0_memory', { action: 'search', query: 'abc' });
      const command = await call('pi_memory_mem0__tools__mem0', { args: 'search abc' });
      failSearch = false;
      for (const result of [search, command]) {
        assert.equal(result.error.code, 'http_error');
        assert.equal(result.httpStatus, 503);
        assert.match(result.error.cause.message, /Fixture search unavailable/);
        assert(Buffer.byteLength(result.error.cause.message) <= 4096);
      }
      const timedWrites = () => captures.filter((turn) => turn[0]?.content === 'timed write').length;
      for (const [name, args] of [
        ['mem0', { args: 'add timed write' }],
        ['mem0_memory', { action: 'add', content: 'timed write' }],
      ]) {
        const sent = timedWrites();
        const result = await call('pi_memory_mem0__tools__' + name, args);
        assert.equal(timedWrites(), sent + 1);
        assert.equal(result.error.code, 'timeout');
        assert.match(result.error.cause.message, /Mem0 request timed out/);
        assert.match(result.error.message, /write outcome is unknown/i);
        assert.match(result.error.message, /Inspect stored memories before retrying/);
      }
      const failure = await call('pi_memory__tools__memory', {
        args: 'replace memory absent -> new',
      });
      assert.equal(failure.error?.code, 'command_failed');
      assert.deepEqual((await call('pi_memory__tools__memory_read', read)).entries, []);
      for (const [name, args] of [
        ['pi_task_scheduler__tools__cron', 'run'],
        ['pi_memory_mem0__tools__mem0', 'search'],
        ['pi_telemetry__tools__telemetry', 'unknown'],
      ])
        assert.equal((await call(name, { args })).error?.code, 'command_failed', name);
      const { error } = await call('pi_teamwork__tools__issues', { args: 'FAIL-1' });
      assert.equal(error.code, 'multica_command_failed');
      assert.equal(error.cause?.source, 'Multica CLI');
      assert.match(error.cause.message, /fixture offline/);
      assert.match(error.recovery, /inspect issue state/);
      // Compact, then leave enough bookkeeping entries to bury the marker
      // before the next generation. Only the refreshed system snapshot counts.
      await call('pi_memory__tools__memory_add', add);
      const { durable } = await harness.harness(ctx);
      const root = await durable.root(ctx);
      const { CompactionEntry } = await api('src/api/v1/worker');
      await durable.commit(async (tx) => {
        await tx.appendEntry(root.id, {
          kind: CompactionEntry.kind,
          head: 'self',
          data: { reason: 'manual' },
          model: [{ role: 'user', content: 'Summary', timestamp: Date.now() }],
        });
        for (let i = 0; i < 20; i++) await tx.appendEntry(root.id, { kind: 'test.note' });
      }, ctx);
      let instructions = '';
      writeFileSync(join(work, 'trace.png'), FAUX_IMAGE, 'base64');
      harness.respond([
        (input) => {
          instructions = JSON.stringify(
            input.messages.filter((message) => message.role === 'system'),
          );
          return fauxAssistantMessage([fauxText('inspected')]);
        },
      ]);
      assert.equal((await harness.ask('Inspect @trace.png', ctx)).status, 'done');
      await call('pi_telemetry__tools__telemetry', { args: 'flush' });
      const activation = await run(
        'return await tools.pi_goal__tools__goal({args:"Check local parity"})',
        [fauxAssistantMessage([fauxText('{"ok":true,"reason":"checked"}')])],
      );
      assert(instructions.includes(add.content), 'Compaction must refresh the memory snapshot');
      assert.match(instructions, /Do not retry an accepted write/);
      assert.match(JSON.stringify(activation), /A goal is now active with condition/);
      assert(imageTrace, 'Roam trace must mark an omitted image');
      for (const name of ['lark-im', 'wecomcli-calendar', 'dws-fixture', 'computer-use']) {
        const path = instructions.match(new RegExp('\\(([^()]*?/' + name + '/SKILL.md)\\)'))?.[1];
        assert(path && existsSync(path), 'Missing skill file on a later turn: ' + name);
        assert(readFileSync(path, 'utf8').includes('description:'), name);
      }
      const typed = await run(`return await Promise.all([
        tools.pi_computer_use__tools__computer_use_type_text({ text: "first", session: "named" }),
        tools.pi_computer_use__tools__computer_use_type_text({ text: "second" })
      ])`);
      for (const result of typed) assert.match(JSON.stringify(result), /accepted/);
      const actions = readFileSync(driver + '.log', 'utf8').trim().split('\n');
      assert.deepEqual(actions.map((line) => line.split(' ').slice(0, 2).join(' ')),
        ['begin first', 'end first', 'begin second', 'end second']);
      assert.notEqual(actions[0].split(' ')[2], actions[2].split(' ')[2], 'Expected two driver proxies');
      const later = 'Fixture prefers apricots.';
      await call('pi_memory__tools__memory_add', { ...add, content: later });
      async function inspectSnapshot(expected) {
        harness.respond([(input) => {
          const system = JSON.stringify(input.messages.filter((m) => m.role === 'system'));
          assert(system.includes(add.content));
          assert.equal(system.includes(later), expected, 'Only a new head marker refreshes the snapshot');
          return fauxAssistantMessage([fauxText('inspected')]);
        }]);
        assert.equal((await harness.ask('check memory', ctx)).status, 'done');
      }
      await inspectSnapshot(false);
      await harness.restart(ctx);
      await inspectSnapshot(false);
      const current = (await harness.harness(ctx)).durable;
      await current.commit((tx) => tx.appendEntry(root.id, {
        kind: CompactionEntry.kind,
        head: 'self',
        data: { reason: 'manual' },
        model: [{ role: 'user', content: 'New summary', timestamp: Date.now() }],
      }), ctx);
      await harness.restart(ctx);
      await inspectSnapshot(true);
      // A file mention alone doesn't exercise the profile's inline image forwarding.
      harness.respond([
        ({ messages }) => {
          const parts = messages.filter((m) => m.role === 'user').at(-1).content;
          assert(parts.some((part) => part.type === 'image' && part.data === FAUX_IMAGE));
          assert(parts.some((part) => part.type === 'text' && part.text.includes(uploaded)));
          return fauxAssistantMessage([fauxText('upload checked')]);
        },
      ]);
      const activeRoot = await (await harness.harness(ctx)).durable.root(ctx);
      const submission = await activeRoot.submit(
        { type: 'input', content: [{ type: 'text', text: 'trace image' }, upload] },
        ctx,
      );
      assert.equal((await submission.wait(ctx)).status, 'done');
      assert.equal(readFileSync(uploaded, 'base64'), FAUX_IMAGE);
      console.log(
        'Local command errors, tool instructions, goal activation, image traces and inline uploads passed',
      );
    } else if (nativeChecks.length) {
      const names = await run('return Object.keys(tools).filter(name => name.includes("screenshot"))');
      assert(names.includes('pi_browser_use__tools__browser_take_screenshot'));
      assert(!names.some((name) => name.endsWith('_analyze_screenshot')));
      for (const [name, args, pattern] of nativeChecks) {
        const pkg = name.startsWith('browser_') ? 'pi_browser_use' : 'pi_computer_use';
        const tool = pkg + '__tools__' + name;
        // Check the PNG signature inside code mode before a large image can truncate its JSON output.
        const result = name === 'browser_take_screenshot'
          ? await run(`const result = await tools.${tool}(${JSON.stringify(args)});
              return { header: result.find(item => item.type === "image")?.data.slice(0, 16) };`)
          : await call(tool, args);
        assert(!result?.error && !result?.isError, name);
        assert(pattern.test(JSON.stringify(result)), name);
      }
      console.log('Native checks passed on CLI and local Roam for ' + nativeChecks.map(([name]) => name).join(', '));
    } else if (locations || process.argv.includes('--lifecycle')) {
      await checkLifecycle({
        api,
        ctx,
        harness,
        call,
        locations,
        SessionSettings,
        agent,
        fauxAssistantMessage,
        fauxText,
      });
    } else if (process.argv.includes('--benchmark')) {
      await benchmark({ call, started, remote, plugins: plugins.length });
    } else {
      const initialCaptures = captures.length;
      const initialRecalls = recalls;
      let request;
      harness.respond([
        (input) => {
          request = JSON.stringify(input.messages);
          return fauxAssistantMessage([fauxText('ok')]);
        },
      ]);
      assert.equal((await harness.ask('Check @fixture.txt', ctx)).status, 'done');
      checkOffice(target);
      assert.match(request, /Memory Guidance/);
      assert.match(request, /Fixture memory via Mem0/);
      assert.equal(recalls, initialRecalls + 1);
      await expectCapture(initialCaptures, 'ok');
      assert.match(request, /Roam attachment integration fixture/);
      assert.doesNotMatch(request, /Wrong machine/);
      for (const name of [
        ...(remote ? ['lark-im', 'wecomcli-calendar'] : ['lark-cli-fixture', 'wecom-cli-fixture']),
        'dws-fixture',
      ]) {
        const path = request.match(new RegExp('\\(([^()]*?/' + name + '/SKILL.md)\\)'))?.[1];
        assert(path && existsSync(path), name + ' skill was missing on Work');
      }
      for (const pkg of ['pi-lark', 'pi-wecom', 'pi-dingtalk']) verified.add(pkg);
      assert.match(request, /teamwork-guidance/);
      await comparePaired({ run, call, toolResults, replies, verified, activated });
      if (remote) assert(!existsSync(join(process.env.PI_AGENT_HOME, 'memories', 'MEMORY.md')));
      assert.deepEqual(await call('pi_memory__tools__memory_read', read), expected);
      assert.equal(readFileSync(join(agent, 'memories', 'MEMORY.md'), 'utf8').trim(), add.content);
      for (const [name, match] of [
        ['pi_browser_use__tools__browser_tools', /Browser tool groups/],
        ['pi_computer_use__tools__computer_use_tools', /Computer-use tool groups/],
        ['pi_security__tools__pi_security_status', /Pi security: enabled/],
        ['pi_goal__tools__goal', /No goal was set/],
        ['pi_channels__tools__channel', /sink/],
        ['pi_memory_mem0__tools__mem0', /Mem0: active/],

        ['pi_telemetry__tools__telemetry', /Telemetry:/],
      ])
        assert.match(
          JSON.stringify(await call(name, name.endsWith('__goal') ? { args: 'clear' } : {})),
          match,
        );
      await checkScheduler({
        harness,
        ctx,
        call,
        run,
        remote,
        agent,
        target,
        model,
        provider,
        fauxAssistantMessage,
        fauxText,
      });
      const memory = async (args) => (await call('pi_memory__tools__memory', { args }))[0].text;
      assert.match(await memory('add user Fixture orange'), /Added/);
      assert.match(await memory('replace user Fixture orange -> Fixture peach'), /Replaced/);
      assert.match(await memory('read user'), /Fixture peach/);
      assert.match(await memory('remove user Fixture peach'), /Removed/);
      settings['pi-security'] = denyRemove;
      save();
      respond(
        'return await tools.pi_memory__tools__memory_remove({target:"memory",oldText:"Fixture prefers apples."})',
      );
      await harness.ask('remove', ctx);
      assert.match(harness.results().at(-1).text, /Fixture policy/);
      respond(
        'return await tools.pi_memory__tools__memory({args:"remove memory Fixture prefers apples."})',
      );
      await harness.ask('remove via command', ctx);
      assert.match(harness.results().at(-1).text, /Fixture policy/);
      assert.deepEqual(await call('pi_memory__tools__memory_read', read), expected);
      verified.add('pi-security');
      await checkGoal({ harness, ctx, run, fauxAssistantMessage, fauxText });
      verified.add('pi-goal');
      await call('pi_telemetry__tools__telemetry', { args: 'flush' });
      assert(toolTrace, 'OTLP collector should receive the goal evaluation span');
      verified.add('pi-telemetry');

      if (remote)
        assert.equal(readFileSync(join(target, 'late-process-closed'), 'utf8'), 'unclaimed');
      const snapshots = join(agent, 'roam', 'pi-memory-mem0', 'sessions.sqlite');
      const warnings = [];
      const log = console.error;
      try {
        console.error = (...args) => warnings.push(args.join(' '));
        for (let i = 0; i < 2; i++) {
          harness.respond([fauxAssistantMessage([fauxText('oversized turn')])]);
          const start = warnings.length;
          assert.equal((await harness.ask('private-fixture'.repeat(4500), ctx)).status, 'done');
          assert(warnings.slice(start).some((line) =>
            line.includes('[pi-memory-mem0] Automatic capture skipped')));
        }
        const db = new DatabaseSync(snapshots);
        try {
          db.exec(`CREATE TRIGGER reject_capture BEFORE INSERT ON snapshots
            WHEN NEW.kind='mem0-pending-capture'
            BEGIN SELECT RAISE(ABORT, 'private-fixture'); END`);
          harness.respond([fauxAssistantMessage([fauxText('storage failure')])]);
          assert.equal((await harness.ask('private-fixture', ctx)).status, 'done');
          assert(warnings.some((line) =>
            line.includes('[pi-memory-mem0] Automatic capture could not be saved')));
          assert(!captures.some((turn) => turn[1]?.content === 'storage failure'));
        } finally {
          db.exec('DROP TRIGGER IF EXISTS reject_capture');
          db.close();
        }
      } finally {
        console.error = log;
      }
      assert(!warnings.join('').includes('private-fixture'));
      // Leave an unconfirmed write in the self-hosted outbox. The restart replaces
      // its snapshot, so the archived messages must be readable without it.
      async function checkPausedCapture(text, reason) {
        const sent = captures.length;
        const warnings = [];
        try {
          console.error = (...args) => warnings.push(args.join(' '));
          harness.respond([fauxAssistantMessage([fauxText(text)])]);
          assert.equal((await harness.ask('archive fixture', ctx)).status, 'done');
          await expectCapture(sent, text, 'archive fixture');
          const deadline = AbortSignal.timeout(5000);
          while (!warnings.some((line) => line.includes('[pi-memory-mem0]') && line.includes(reason))) {
            if (deadline.aborted) assert.fail('Missing capture warning: ' + reason);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        } finally {
          console.error = log;
        }
        assert(!warnings.some((line) => line.includes('private capture response')));
        harness.respond([fauxAssistantMessage([fauxText(text + ' queued')])]);
        assert.equal((await harness.ask('next turn', ctx)).status, 'done');
        assert.equal(captures.length, sent + 1);
        const db = new DatabaseSync(snapshots, { readOnly: true });
        try {
          const rows = db.prepare("SELECT body FROM snapshots WHERE kind='mem0-pending-capture'").all();
          const pending = rows.map((row) => JSON.parse(row.body).data.pending)
            .find((turns) => turns[0]?.messages[1]?.content === text);
          assert.deepEqual(pending?.map((turn) => turn.messages[1].content), [text, text + ' queued']);
        } finally {
          db.close();
        }
      }
      await checkPausedCapture('pending archive', 'outcome is unknown');
      const config = settings['pi-memory-mem0'];
      config.userId = 'second-scope';
      save();
      await harness.restart(ctx);
      await checkPausedCapture('second capture', 'write failed');
      config.userId = 'unavailable-scope';
      save();
      await harness.restart(ctx);
      await checkPausedCapture('unavailable capture', 'Capture paused with pending turns retained');
      config.userId = 'fixture';
      save();
      const beforeRestart = recalls;
      await harness.restart(ctx);
      let restored;
      harness.respond([
        (input) => {
          restored = input.messages
            .filter((m) => m.role === 'system')
            .map((m) => m.content)
            .join('\n');
          return fauxAssistantMessage([fauxText('ready')]);
        },
      ]);
      assert.equal((await harness.ask('resume', ctx)).status, 'done');
      assert.match(restored, /Memory Guidance/);
      const outbox = new DatabaseSync(snapshots, {
        readOnly: true,
      });
      try {
        const archived = outbox
          .prepare('SELECT body FROM deferred')
          .all()
          .flatMap((row) => JSON.parse(row.body).data.turns ?? []);
        assert(
          archived.some((turn) => turn.messages[1]?.content === 'pending archive'),
          'The deferred archive lost the original messages',
        );
        assert.equal(captures.filter((turn) => turn[1]?.content === 'pending archive').length, 1);
      } finally {
        outbox.close();
      }
      assert.equal(recalls, beforeRestart, 'Session-scoped recall must survive a restart');
      assert(!restored.includes(add.content), 'A restart must preserve the frozen memory snapshot');
      assert.deepEqual(await call('pi_memory__tools__memory_read', read), expected);
      settings['pi-image-gen'] = { defaultModel: provider + '/faux-image' };
      save();
      const image = await call('pi_image_gen__tools__image_generate', {
        prompt: 'fixture',
        filename: 'fixture',
      });
      assert.equal(image.provider, provider, JSON.stringify(image).slice(0, 320));
      assert.equal(
        readFileSync(join(work, '.pi/images/fixture.png')).toString('base64'),
        FAUX_IMAGE,
      );
      assert.deepEqual(harness.errors, []);
      await checkMem0({
        harness,
        ctx,
        call,
        respond,
        settings,
        save,
        agent,
        native,
        recalls: () => recalls,
      });
      if (!remote) {
        // A host can answer a prompt even when a feature failed to start.
        // Replace only the fixture's snapshot DB and probe both services.
        const db = join(agent, 'roam', 'pi-memory', 'sessions.sqlite');
        const original = readFileSync(db);
        const damaged = db + '.damaged';
        writeFileSync(damaged, 'invalid SQLite fixture');
        renameSync(damaged, db);
        await harness.restart(ctx);
        assert.equal((await call('pi_task_scheduler__tools__scheduler_list')).total, 0);
        respond('return await tools.pi_memory__tools__memory_read({target:"memory"})');
        assert.equal((await harness.ask('probe failed memory', ctx)).status, 'done');
        assert.equal(
          harness.results().at(-1).isError,
          true,
          'Memory startup failure must be observable',
        );
        writeFileSync(db, original);
        await harness.restart(ctx);
        assert.deepEqual(await call('pi_memory__tools__memory_read', read), expected);
      }
      const errorsBefore = harness.errors.length;
      let received;
      harness.respond([
        (input) => {
          received = input.messages
            .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
            .find((c) => c.type === 'image' && c.data.length === largeImage.length);
          return fauxAssistantMessage([fauxText('inspected')]);
        },
      ]);
      assert.equal((await harness.ask('Inspect @large.png', ctx)).status, 'done');
      assert(received?.data === largeImage, 'Roam lost a 9 MiB attachment');
      assert.equal(harness.errors.length, errorsBefore);
      verified.add('pi-attachments');
      assert.deepEqual(
        [...verified].sort(),
        extensionPackageNames,
        'Every extension needs a paired CLI and Roam behavior check',
      );
      console.log(
        'Loaded ' +
          plugins.length +
          ' packed plugins. CLI and Roam (' +
          (remote ? 'remote pi-env' : 'local') +
          ') checks passed for ' +
          [...verified].sort().join(', '),
      );
    }
  } finally {
    try {
      await harness?.close(ctx);
    } finally {
      await server.close(ctx);
    }
  }
} finally {
  if (mem0.listening) await new Promise((resolve) => mem0.close(resolve));
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
