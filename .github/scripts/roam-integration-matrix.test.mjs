import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { fullMatrix, selectIntegrationMatrix } from './integration-matrix.mjs';
import { packagesToPack, roamJobs, selectRoam } from './roam-integration-matrix.mjs';
import { extensionPackageNames } from '../../tests/fixtures/extension-packages.ts';

test('selects consumers of bundled policy and authorization code', () => {
  for (const name of ['pi-teamwork', 'pi-task-scheduler', 'pi-memory', 'pi-memory-mem0']) {
    const selected = selectRoam([`packages/${name}/src/command-policy.ts`]);
    assert(selected.includes('pi-security'));
    assert(packagesToPack(selected).includes('@amaster.ai/pi-security'));
  }
  assert(selectRoam(['packages/pi-security/src/feature.ts']).includes('pi-memory'));
  assert(selectRoam(['packages/pi-goal/src/roam.ts']).includes('pi-telemetry'));
  assert.deepEqual(selectRoam(['packages/pi-teamwork/src/feature.ts']), ['pi-teamwork']);
});

test('provider build changes in #421 select the same four media cases on both hosts', () => {
  const files = [
    '.github/scripts/build-typescript.mjs',
    '.github/scripts/generate-providers.mjs',
    'packages/pi-image-gen/scripts/generate-providers.mjs',
    'packages/pi-image-gen/src/registry.ts',
    'packages/pi-video-gen/scripts/generate-providers.mjs',
  ];
  const cases = (rows) =>
    rows.map(({ extension, scenario }) => [extension, scenario].filter(Boolean).join('-')).sort();
  const cli = cases(selectIntegrationMatrix(files));
  assert.deepEqual(cli, ['pi-image-gen', 'pi-video-gen-linux', 'pi-video-gen-macos', 'pi-video-gen-windows']);
  assert.deepEqual(cases(roamJobs(selectRoam(files))), cli);
});

test('generic build and package checks do not expand a single-plugin change', () => {
  const files = ['.github/scripts/build-typescript.mjs', '.github/scripts/check-packages.mjs'];
  assert.deepEqual(selectIntegrationMatrix(files), []);
  assert.deepEqual(selectRoam(files), []);
  files.push('packages/pi-image-gen/src/index.ts');
  assert.deepEqual(selectRoam(files), ['pi-image-gen']);
  assert.deepEqual(selectIntegrationMatrix(files).map((row) => row.extension), ['pi-image-gen']);
});

test('every plugin has a case, including those outside the CLI matrix', () => {
  const all = selectRoam(['packages/shared/roam/extension/hooks.ts']);
  assert.deepEqual(all, extensionPackageNames);
  const related = {
    'pi-memory': ['pi-memory', 'pi-task-scheduler'],
    'pi-memory-mem0': ['pi-memory', 'pi-memory-mem0', 'pi-security'],
    'pi-security': ['pi-memory', 'pi-memory-mem0', 'pi-security', 'pi-task-scheduler'],
  };
  assert.deepEqual(selectRoam(['.github/workflows/roam-integration.yml']), all);
  assert.deepEqual(selectRoam(['.github/scripts/roam-e2e.mjs']), all);
  for (const id of all) {
    const picked = selectRoam(['packages/' + id + '/package.json']);
    assert.deepEqual(picked, related[id] ?? [id]);
  }
});
test('filter docs, deduplicate packages and select the owners of changed tests', () => {
  assert.deepEqual(
    selectRoam(['README.md', 'packages/shared/README.md', 'packages/pi-goal/README.md']),
    [],
  );
  assert.deepEqual(
    selectRoam([
      'packages/pi-image-gen/src/index.ts',
      'packages/pi-image-gen/src/roam.ts',
      'tests/roam-telemetry.check.mjs',
    ]),
    ['pi-image-gen', 'pi-telemetry'],
  );
  assert.deepEqual(selectRoam(['tests/roam-media.check.mjs']), ['pi-image-gen', 'pi-video-gen']);
  assert.deepEqual(selectRoam(['packages/pi-lark/skills/a/SKILL.md']), ['pi-lark']);
  assert.deepEqual(selectRoam(['pnpm-lock.yaml']), extensionPackageNames);
  assert.deepEqual(selectRoam([], 'pi-goal'), ['pi-goal']);
  assert.throws(() => selectRoam([], 'unknown'));
});

test('Roam owns its gateway tests and packs only the cases and their fixtures', () => {
  assert.deepEqual(selectRoam(['.github/workflows/ci.yml', '.github/workflows/integration.yml']), []);
  assert(selectRoam(['tests/roam-live.check.mjs']).includes('pi-telemetry'));
  assert.deepEqual(selectRoam(['tests/roam-local.mjs']), extensionPackageNames);
  assert.deepEqual(packagesToPack(['pi-goal']), ['@amaster.ai/pi-goal', '@amaster.ai/pi-telemetry']);
  assert.deepEqual(packagesToPack(['pi-security']), [
    '@amaster.ai/pi-security',
    '@amaster.ai/pi-telemetry',
    '@amaster.ai/pi-memory-mem0',
  ]);
});

test('only Roam Integration expands the selected plugins into separate checks', () => {
  const read = (name) => readFileSync(new URL('../workflows/' + name + '.yml', import.meta.url), 'utf8');
  const roam = read('roam-integration');
  assert.match(roam, /name: .*'Live'.*'Local'.* E2E \(\$\{\{ matrix\.extension \}\}/);
  assert.match(roam, /include: \$\{\{ fromJSON\(needs\.detect-extension-matrix\.outputs\.jobs\) \}\}/);
  assert.match(roam, /fail-fast: false/);
  assert.match(roam, /needs\.extension-tool-matrix\.result == 'success'/);
  assert.doesNotMatch(read('ci'), /roam-integration\.yml|matrix\.extension/);
});

test('gateway checks preserve spaces in the model argument', async () => {
  const { toolArguments } = await import('../../tests/roam-live.check.mjs');
  const parse = (code) => toolArguments(code, 'tools.image');
  assert.deepEqual(parse("return await tools.image({ prompt: 'a solid red square' });"), {
    prompt: 'a solid red square',
  });
  assert.equal(
    parse('return await tools.image({"prompt":"a  solid red square"})').prompt,
    'a  solid red square',
  );
  assert.throws(() => parse('return await tools.other({})'));
  assert.throws(() => parse('return await tools.image({prompt:run()})'));
  assert.throws(() => parse('return await tools.image({}); other({})'));
});

test('Roam runs the CLI tasks and prompts except browser sessions, and each local check once', () => {
  const jobs = roamJobs(extensionPackageNames);
  assert.deepEqual(
    jobs.filter((row) => row.local).map((row) => row.extension),
    extensionPackageNames,
  );
  const tasks = jobs.filter((row) => row.live).map(({ local, live, ...row }) => row);
  const expected = fullMatrix.filter((row) => row.scenario !== 'session');
  assert.equal(tasks.length, expected.length);
  for (const task of expected) assert(tasks.some((row) => JSON.stringify(row) === JSON.stringify(task)));
  assert.equal(roamJobs(['pi-web-access']).length, 3);
  assert(packagesToPack(['pi-channels']).includes('@amaster.ai/pi-telemetry'));
});

test('both integrations gate the runtime, approval, smoke, and matrix and configure Phoenix', () => {
  for (const file of ['integration', 'roam-integration']) {
    const workflow = readFileSync(new URL('../workflows/' + file + '.yml', import.meta.url), 'utf8');
    for (const name of [
      'Detect extension E2E matrix',
      'Pi runtime integration',
      'Pi runtime smoke (Stage B)',
      'Approve secret-backed Integration',
    ])
      assert(workflow.includes('name: ' + name));
    assert.match(
      workflow,
      /integration-approval:\s+name: Approve secret-backed Integration\s+needs: pi-runtime/,
    );
    assert.match(workflow, /pi-runtime-smoke:[\s\S]*?needs: integration-approval/);
    assert.match(workflow, /needs\.pi-runtime-smoke\.result == 'success'/);
    assert.match(workflow, /needs\.extension-tool-matrix\.result == 'success'/);
    for (const key of ['PHOENIX_API_KEY', 'PHOENIX_COLLECTOR_ENDPOINT'])
      assert(workflow.split(key + ': ${{ secrets.' + key + ' }}').length >= 3);
    assert(workflow.includes("vars.PHOENIX_PROJECT_NAME || 'github-pi'"));
  }
});

test('Roam smoke only accepts READY and Phoenix requires one span per invocation', async () => {
  const { checkSmoke, checkSpans } = await import('../../tests/roam-live.check.mjs');
  checkSmoke('READY');
  assert.throws(() => checkSmoke('NOT READY'));
  const bash = { name: 'bash', attributes: { 'tool.name': 'bash' } };
  assert(!checkSpans([bash], ['bash', 'bash']));
  assert(checkSpans([bash, { ...bash }], ['bash', 'bash']));
  assert.throws(() => checkSpans([{ ...bash, name: 'bash probe' }], [], 'probe'));
  for (const key of ['input.value', 'output.value'])
    assert.throws(() => checkSpans([{ ...bash, attributes: { [key]: 'other' } }], [], 'probe'));
});

test('Roam finds a Phoenix trace beyond the newest page', async () => {
  const { verifyPhoenix } = await import('../../tests/roam-live.check.mjs');
  const { mock } = await import('node:test');
  const cursors = [];
  const get = mock.method(globalThis, 'fetch', async (url) => {
    cursors.push(url.searchParams.get('cursor'));
    if (cursors.length === 1) return Response.json({ data: [], next_cursor: 'older' });
    return Response.json({
      data: [
        {
          name: 'chat-turn',
          status_code: 'OK',
          context: { trace_id: 'found' },
          attributes: { 'session.id': 'roam-test', 'user.id': 'case', 'llm.model_name': 'test' },
        },
      ],
    });
  });
  try {
    await verifyPhoenix('case', { PHOENIX_COLLECTOR_ENDPOINT: 'https://example.test' }, 'start', []);
    assert.deepEqual(cursors, [null, 'older']);
  } finally {
    get.mock.restore();
  }
});

test('Roam reports the failed live step without printing private model or tool data', async () => {
  const { liveCase } = await import('../../tests/roam-live.check.mjs');
  const { mock } = await import('node:test');
  const { ModelRuntime } = await import('../../packages/pi-goal/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const create = mock.method(ModelRuntime, 'create', async () => ({
    registerProvider() {},
    getModel() { return {}; },
    dispose() {},
    streamSimple(_model, input, options) {
      systemPrompt = input.systemPrompt;
      toolDescription = input.messages?.[0]?.toolsAdded?.[0]?.description;
      if (answer.status) options.onResponse({ status: answer.status });
      if (answer instanceof Error) throw answer;
      return { result: async () => answer };
    },
  }));
  let systemPrompt;
  let toolDescription;
  let answer;
  let replies;
  const runtime = {
    api: async () => ({ fauxAssistantMessage: () => ({}), fauxToolCall: () => ({}) }),
    harness: {
      respond(steps) { replies = steps; },
      async ask() {
        try {
          const text = [
            'tools.pi_memory__tools__memory_add(',
            'tools.pi_image_gen__tools__image_generate(',
            'tools.pi_web_access__tools__web_search(',
          ].join(' ');
          const system = { role: 'system', toolsAdded: [{ name: 'codemode', description: 'Run JavaScript' }] };
          await replies[1]({ messages: [system, { role: 'toolResult', content: [{ text }] }] }, {});
        } catch (error) {
          return { status: 'unanswered', reason: 'model_error', detail: error.message };
        }
        throw Error('Expected the gateway step to fail');
      },
    },
  };
  try {
    const call = (code) => ({ type: 'toolCall', name: 'codemode', arguments: { code } });
    for (const [reply, expected] of [
      [new Error('ECONNRESET private-token'), /ECONNRESET/],
      [new Error('private-token'), /no safe gateway detail/],
      [{ stopReason: 'error', status: 503, errorMessage: 'private-token' }, /HTTP 503/],
      [{ stopReason: 'error', errorMessage: '429 private-token\n::error::injected' }, /HTTP 429/],
      [{ stopReason: 'stop', content: [{ text: 'private-token' }] }, /expected toolUse.*got stop/],
      [{ stopReason: 'toolUse', content: [] }, /expected 1 tool call.*got 0/],
      [{ stopReason: 'toolUse', content: [call(undefined)] }, /missing codemode code/],
      [{ stopReason: 'toolUse', content: [call('tools.other({secret:"private-token"})')] }, /wrong target.*tools.pi_memory__tools__memory_add/],
      [{ stopReason: 'toolUse', content: [call('const privateToken = "private-token"; return tools.pi_memory__tools__memory_add({})')] }, /expected a single literal call.*target present/],
      [{ stopReason: 'toolUse', content: [call('tools.pi_memory__tools__memory_add({key:private-token})')] }, /invalid JSON arguments/],
    ]) {
      answer = reply;
      await assert.rejects(liveCase('pi-memory', {}, runtime), (error) => {
        assert.match(error.message, /pi-memory.*memory_add.*model_error/);
        assert.match(error.message, expected);
        assert.doesNotMatch(error.message, /private-token|injected/);
        return true;
      });
    }
    assert.match(toolDescription, /return await tools\.pi_memory__tools__memory_add\(/);
    assert.doesNotMatch(toolDescription, /memory_read/);
    answer = {
      stopReason: 'toolUse',
      content: [call('tools.pi_image_gen__tools__image_generate({prompt:"private-token",n:2})')],
    };
    await assert.rejects(liveCase('pi-image-gen', {}, runtime), (error) => {
      assert.match(error.message, /image_generate.*unexpected extra arguments alongside prompt/);
      assert.doesNotMatch(error.message, /private-token/);
      return true;
    });
    const target = 'tools.pi_web_access__tools__web_search';
    const dashscope = fullMatrix.find((row) => row.provider === 'dashscope');
    // Run the search step through the default variant of this in-process harness.
    fullMatrix.push({ ...dashscope, provider: '' });
    try {
      answer = {
        stopReason: 'toolUse',
        content: [call(`const result = await ${target}({"query":"Qwen3.8 Max model release"}); return result;`)],
      };
      await assert.rejects(liveCase('pi-web-access', {}, runtime), /single literal call.*target present/);
      assert(systemPrompt.includes('return await ' + target + '('));
    } finally {
      fullMatrix.pop();
    }
    // Reproduce the nested request independently of a live Firecrawl account.
    fullMatrix.push({ extension: 'pi-fixture', tools: 'web_fetch', prompt: 'test' });
    try {
      answer = { stopReason: 'error', status: 503, errorMessage: 'private-token' };
      runtime.harness.ask = async () => {
        await replies[2]({}, {});
        try {
          await replies[3]({ messages: [{ role: 'toolResult', isError: true }] }, {});
        } catch (error) {
          return { status: 'unanswered', reason: 'model_error', detail: error.message };
        }
        throw Error('Expected failed summary result');
      };
      await assert.rejects(liveCase('pi-fixture', {}, runtime), /web_fetch summary.*HTTP 503/);
    } finally {
      fullMatrix.pop();
    }
  } finally {
    create.mock.restore();
  }
});

test('fork checks run local Work once per plugin and preserve every reviewed live case', () => {
  const selected = ['pi-task-scheduler', 'pi-web-access', 'pi-security'];
  const offline = roamJobs(selected, { offline: true });
  assert.deepEqual(offline, selected.map(extension => ({ extension, local: true, live: false })));
  const reviewed = roamJobs(selected, { passed: selected });
  assert.deepEqual(reviewed.map(row => row.tools), roamJobs(selected).filter(row => row.live).map(row => row.tools));
  assert(reviewed.every(row => row.live && !row.local));
  assert.deepEqual(roamJobs(selected, { passed: ['pi-task-scheduler'] }).filter(row => row.local)
    .map(row => row.extension), ['pi-web-access', 'pi-security']);
});
