import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { test } from 'vitest';
import { fullMatrix, selectIntegrationMatrix } from './integration-matrix.mjs';

test('uses non-thinking tool integration while retaining the reasoning smoke check', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const matrix = workflow.slice(workflow.indexOf('  extension-tool-matrix:'));
  const smoke = workflow.slice(workflow.indexOf('  pi-runtime-smoke:'), workflow.indexOf('  extension-tool-matrix:'));
  assert.equal(matrix.match(/--thinking off/g)?.length, 2);
  assert.doesNotMatch(matrix, /--thinking high/);
  assert.match(smoke, /--thinking xhigh/);
});

const expectedComputerUseScenarios = [
  ['pi-computer-use', 'linux'],
  ['pi-computer-use', 'macos'],
  ['pi-computer-use', 'windows'],
];

const expectedVideoGenScenarios = [
  ['pi-video-gen', 'linux'],
  ['pi-video-gen', 'macos'],
  ['pi-video-gen', 'windows'],
];

test('PR runners use read-only checkouts and reserve live credentials for trusted runs', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const roam = await readFile(new URL('../workflows/roam-integration.yml', import.meta.url), 'utf8');
  const fork = await readFile(new URL('../workflows/fork-integration.yml', import.meta.url), 'utf8');

  for (const file of [workflow, roam]) {
    assert.match(file, /pull_request:\s+branches: \[master, main\]/);
    assert.doesNotMatch(file, /pull_request_target|allow-unsafe-pr-checkout/);
    assert.match(file, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
    assert.match(file, /inputs\.reviewed_sha/);
    assert.match(file, /persist-credentials: false/);
    assert.match(file, /always\(\)/);
  }
  assert.match(fork, /environment:\s+name: fork-integration/);
  assert.match(fork, /github\.ref == 'refs\/heads\/master'/);
  assert.match(fork, /\.head\.sha == \$sha/);
  const observer = fork.split('  checks:\n')[1].split('  cli:\n')[0];
  assert.match(observer, /ref: \$\{\{ github.sha \}\}/);
  assert.match(observer, /persist-credentials: false/);
  assert.doesNotMatch(observer, /statuses: write|secrets: inherit|ref: .*inputs/);
  assert.match(fork, /reconcile:\s+needs: \[approve, cli, roam, checks, report\]\s+if: always\(\)[\s\S]*steps: \*sync-checks/);
  assert.equal(fork.match(/actions\/checkout/g)?.length, 1);
  assert.match(workflow, /integration-approval:\s+name: Approve secret-backed Integration/);
  assert.match(workflow, /pi-runtime-smoke:[\s\S]*?needs: integration-approval/);
  assert.match(workflow, /extension-tool-matrix:[\s\S]*?needs: \[detect-extension-matrix, integration-approval\]/);
  assert.equal(workflow.match(/persist-credentials: false/g)?.length, 7);
  assert.equal(workflow.match(/ref: \$\{\{ env\.INTEGRATION_CHECKOUT_REF \}\}/g)?.length, 7);
  assert.match(workflow, /browserless-session-e2e:[\s\S]*?needs: \[detect-extension-matrix, integration-approval, extension-tool-matrix\]/);
  assert.doesNotMatch(workflow, /integration-approved/);
  assert.match(workflow, /PI_INTEGRATION_BASE_URL and PI_INTEGRATION_API_KEY are required for Stage B/);
  assert.match(workflow, /PI_INTEGRATION_\* secrets are required for Stage C/);
});

test('a successful offline CLI run queues one review for the exact open fork head', async () => {
  const workflow = await readFile(new URL('../workflows/integration-result.yml', import.meta.url), 'utf8');
  const job = workflow.split('  request-fork-review:\n')[1];
  assert.ok(job, 'missing automatic fork review');
  assert.match(job, /workflow_run\.event == 'pull_request'/);
  assert.match(job, /workflow_run\.path == '\.github\/workflows\/integration\.yml'/);
  assert.match(job, /workflow_run\.conclusion == 'success'/);
  assert.match(job, /workflow_run\.head_repository\.full_name != github\.repository/);
  assert.doesNotMatch(job, /statuses: write|secrets\.|actions\/checkout|download-artifact/);
  // Fork workflow_run payloads can have an empty pull_requests array, as in #428.
  const sha = 'a'.repeat(40);
  const head = { repo: { full_name: 'fork/pi' }, ref: 'feat/images', sha };
  const pr = { number: 428, state: 'open', draft: false, head, base: { ref: 'master' } };
  const queue = (current = pr, runs = []) => execFileSync('bash', ['-eo', 'pipefail', '-c', `
    gh() {
      case "$*" in
        *pulls*"head=fork:feat/images"*) echo "$PULLS" ;;
        *fork-integration.yml/runs*) echo "$RUNS" ;;
        "workflow run "*) echo "$*" ;;
        *) exit 2 ;;
      esac
    }
  ` + job.split('        run: |\n')[1]], {
    encoding: 'utf8', env: {
      PATH: process.env.PATH, GITHUB_REPOSITORY: 'org/pi', FORK: head.repo.full_name, BRANCH: head.ref, SHA: sha,
      PULLS: JSON.stringify([current]), RUNS: [{ workflow_runs: [] }, { workflow_runs: runs }].map((page) => JSON.stringify(page)).join('\n'),
    },
  });
  const expected = 'workflow run fork-integration.yml --repo org/pi --ref master -f pr=428 -f sha=' + sha + '\n';
  assert.equal(queue(), expected);
  assert.equal(queue({ ...pr, state: 'closed' }), '');
  assert.equal(queue({ ...pr, draft: true }), '');
  assert.equal(queue({ ...pr, base: { ref: 'other' } }), '');
  for (const changes of [{ sha: 'b'.repeat(40) }, { ref: 'other' }, { repo: { full_name: 'fork/other' } }])
    assert.equal(queue({ ...pr, head: { ...head, ...changes } }), '');
  const previous = { id: 84, run_number: 4, display_title: 'Review fork PR #428 at ' + sha, status: 'waiting' };
  assert.equal(queue(pr, [previous]), '');
  const passed = { ...previous, status: 'completed', conclusion: 'success' };
  const failed = { ...passed, id: 85, run_number: 5, conclusion: 'failure' };
  assert.equal(queue(pr, [passed]), '');
  assert.equal(queue(pr, [failed]), expected);
  assert.equal(queue(pr, [failed, passed]), expected);
  assert.equal(queue(pr, [failed, previous]), '');
  assert.equal(queue(pr, [failed, { ...passed, id: 86, run_number: 6 }]), '');
  assert.equal(queue(pr, [{ ...previous, display_title: 'Review fork PR #428 at old' }]), expected);
});

test('reviewed fork dispatch accepts only the exact open PR revision', async (t) => {
  const workflow = await readFile(new URL('../workflows/fork-integration.yml', import.meta.url), 'utf8');
  const script = workflow.split('        run: |\n')[1].split('      - name:')[0];
  const root = await mkdtemp(tmpdir() + '/pi-fork-review-');
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const sha = 'a'.repeat(40);
  const pr = { state: 'open', head: { repo: { full_name: 'fork/pi' }, sha }, base: { ref: 'master', sha: 'b'.repeat(40) } };
  const run = (data) => execFileSync('bash', ['-c', 'set -eo pipefail\ngh() { cat; }\n' + script], {
    env: { PATH: process.env.PATH, SHA: sha, GITHUB_REPOSITORY: 'org/pi', PR: '42', GITHUB_OUTPUT: root + '/result' },
    input: JSON.stringify(data), stdio: 'pipe',
  });
  run(pr);
  assert.equal(await readFile(root + '/result', 'utf8'), 'sha=' + sha + '\nbase=' + pr.base.sha + '\n');
  run({ ...pr, base: { ...pr.base, ref: 'main' } });
  assert.throws(() => run({ ...pr, base: { ...pr.base, ref: 'feature' } }));
  assert.throws(() => run({ ...pr, state: 'closed' }));
  assert.throws(() => run({ ...pr, head: { ...pr.head, sha: 'c'.repeat(40) } }));
  assert.throws(() => run({ ...pr, head: { ...pr.head, repo: { full_name: 'org/pi' } } }));
});

test('fork status writes stay in the approved master job and use each suite result', async () => {
  const workflow = await readFile(new URL('../workflows/fork-integration.yml', import.meta.url), 'utf8');
  const [runners, report] = workflow.split('  cli:\n')[1].split('  running:\n');
  assert.match(report, /report:[\s\S]*steps: \*publish/);
  assert.doesNotMatch(runners, /statuses: write/);
  assert.match(report, /github.ref == 'refs\/heads\/master' && needs.approve.result == 'success'/);
  assert.ok(report.includes('SHA: ${{ needs.approve.outputs.sha }}'));
  assert.match(report, /group: integration-status-.*needs.approve.outputs.sha.*\s+queue: max/);
  const dispatch = { id: 84, run_number: 4, run_attempt: 2, display_title: 'Review fork PR #42 at reviewed' };
  const publish = (latest, approval = 'success', job = 'report') => execFileSync('bash', ['-ec', `
    gh() {
      case "$*" in
        *workflow_dispatch*) echo "$RUNS" ;;
        *runs/86/attempts/1/jobs*) echo '[{"jobs":[]}]' ;;
        *runs/85/attempts/1/jobs*|*runs/84/attempts/3/jobs*) echo "$APPROVAL" ;;
        *statuses/*) echo "$*" ;;
        *) exit 2 ;;
      esac
    }
  ` + report.split('        run: |\n')[1].split('\n  report:')[0]], {
    encoding: 'utf8', env: {
      PATH: process.env.PATH, SHA: 'reviewed', PR: '42', GITHUB_REPOSITORY: 'org/pi',
      GITHUB_JOB: job, GITHUB_RUN_ID: '84', GITHUB_RUN_NUMBER: '4', GITHUB_RUN_ATTEMPT: '2', CLI: 'success', Roam: 'skipped',
      APPROVAL: JSON.stringify([{ jobs: [
        { name: 'Approve secret-backed fork integration', conclusion: approval },
      ] }]),
      RUNS: [
        { workflow_runs: [{ ...dispatch, id: 88, run_number: 8, display_title: 'Review fork PR #43 at another' }] },
        // An even newer dispatch waiting for a runner cannot hide an approved one.
        { workflow_runs: [{ ...dispatch, id: 86, run_number: 6, run_attempt: 1 }, latest, dispatch] },
      ].map((page) => JSON.stringify(page)).join('\n'),
    },
  });
  assert.equal(publish({ ...dispatch, run_attempt: 3 }), '');
  const newer = { ...dispatch, id: 85, run_number: 5, run_attempt: 1 };
  assert.equal(publish(newer), '');
  assert.equal(publish(newer, 'success', 'running'), '');
  assert.equal(publish(dispatch, 'success', 'running').match(/state=pending/g).length, 2);
  const output = publish(dispatch);
  for (const approval of [null, 'failure', 'cancelled', 'skipped'])
    assert.equal(publish(newer, approval), output);
  assert.match(output, /statuses\/reviewed .*context=CLI integration gate .*state=success/);
  assert.match(output, /statuses\/reviewed .*context=Roam integration gate .*state=failure/);
});

test('integration runners cannot publish or choose a gate status', async () => {
  for (const file of ['integration.yml', 'roam-integration.yml']) {
    const source = await readFile(new URL('../workflows/' + file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /statuses: write|integration-result\.yml/);
    assert.match(source, /test "\$PASSED" = true/);
  }
});

test('only a completed same-repo run for the current PR head can report its own gate', async (t) => {
  const root = await mkdtemp(tmpdir() + '/pi-run-report-');
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const workflow = await readFile(new URL('../workflows/integration-result.yml', import.meta.url), 'utf8');
  assert.match(workflow, /workflow_run:/);
  assert.match(workflow, /group: integration-status-.*workflow_run.head_sha.*\s+queue: max/);
  assert.doesNotMatch(workflow, /actions\/checkout|workflow_call|download-artifact/);
  const script = workflow.split('  request-fork-review:')[0].split('        run: |\n')[1];
  const sha = 'a'.repeat(40);
  const repo = { full_name: 'owner/pi' };
  const run = {
    id: 84, run_number: 4, run_attempt: 2, event: 'pull_request', head_repository: repo, head_sha: sha, conclusion: 'success',
    pull_requests: [{ number: 42, head: { sha }, base: { ref: 'master' } }],
    path: '.github/workflows/integration.yml',
  };
  const pr = { state: 'open', head: { sha, repo }, base: { ref: 'master' }, user: { login: 'dev' } };
  const report = (changes = {}, current = pr, gate = 'success') => {
    writeFileSync(root + '/event', JSON.stringify({ workflow_run: { ...run, ...changes } }));
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', `
      gh() {
        case "$*" in
          *pulls/42) echo "$PR" ;;
          *event=pull_request*) echo "$RUNS" ;;
          *runs/84/attempts/2/jobs*) echo "$JOBS" ;;
          *statuses/*) echo "$*" ;;
          *) exit 2 ;;
        esac
      }
    ` + script], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH, GITHUB_EVENT_PATH: root + '/event', GITHUB_REPOSITORY: repo.full_name,
        GITHUB_SERVER_URL: 'https://github.com', PR: JSON.stringify(current),
        RUNS: JSON.stringify({ workflow_runs: [run, { ...run, id: 83, run_number: 3, run_attempt: 9 }] }),
        JOBS: JSON.stringify([{ jobs: [
          { name: 'Approve secret-backed Integration', conclusion: 'success' },
          { name: 'Pi runtime smoke (Stage B)', conclusion: 'success' },
        ] }, { jobs: [{ name: 'gate', conclusion: gate }] }]),
        SHA: 'wrong', CONTEXT: 'wrong', STATE: 'success',
      },
    });
    if (changes.run_attempt) assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  // An old completion can arrive after either a successful or a failed rerun.
  for (const conclusion of ['success', 'failure']) {
    assert.equal(report({ run_attempt: 1, conclusion }), '');
    assert.equal(report({ id: 83, run_number: 3, run_attempt: 9, conclusion }), '');
  }
  assert.match(report(), new RegExp('statuses/' + sha + ' .*context=CLI integration gate .*state=success'));
  assert.match(report({ path: '.github/workflows/roam-integration.yml' }), /context=Roam integration gate/);
  assert.match(report({ conclusion: 'failure' }), /state=failure/);
  assert.match(report({}, pr, 'skipped'), /state=failure/);
  assert.equal(report({ event: 'workflow_dispatch' }), '');
  assert.equal(report({ path: '.github/workflows/other.yml' }), '');
  assert.equal(report({ head_repository: { full_name: 'fork/pi' } }), '');
  assert.equal(report({}, { ...pr, head: { sha: 'b'.repeat(40), repo } }), '');
  assert.equal(report({}, { ...pr, user: { login: 'dependabot[bot]' } }), '');
});

test('runs the real Cua Driver MCP lifecycle on macOS and Windows', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const job = workflow.slice(
    workflow.indexOf('  computer-use-platform-e2e:'),
    workflow.indexOf('  computer-use-browser-refusal-e2e:'),
  );
  assert.match(job, /runner: macos-15/);
  assert.match(job, /runner: windows-2025/);
  assert.match(job, /node packages\/pi-computer-use\/scripts\/fetch-driver\.mjs/);
  assert.match(job, /pnpm --filter @amaster\.ai\/pi-shared build/);
  assert.match(job, /node \.github\/scripts\/computer-use-driver-e2e\.mjs/);
});

test('verifies perception installation and real inference on every supported target', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const job = workflow.slice(workflow.indexOf('  computer-use-platform-e2e:'), workflow.indexOf('  computer-use-browser-refusal-e2e:'));
  for (const target of ['darwin-arm64', 'linux-x64', 'win32-x64']) {
    assert.ok(job.includes(`perception_target: ${target}`));
  }
  assert.match(job, /node packages\/pi-computer-use\/scripts\/fetch-perception\.mjs \$\{\{ matrix\.perception_target \}\}/);
  assert.match(job, /node \.github\/scripts\/computer-use-perception-e2e\.mjs/);
  assert.match(job, /xvfb-run -a/);
});

test('runs the browser refusal E2E independently of secret-backed integration', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const job = workflow.slice(
    workflow.indexOf('  computer-use-browser-refusal-e2e:'),
    workflow.indexOf('  integration-approval:'),
  );
  assert.match(job, /needs: detect-extension-matrix\n/);
  assert.match(job, /contains\(needs\.detect-extension-matrix\.outputs\.matrix, 'pi-computer-use'\)/);
  assert.match(job, /PI_INTEGRATION_MODEL: ''/);
  assert.doesNotMatch(job, /secrets\./);
  assert.match(job, /xvfb-run -a node tests\/computer-use-browser-refusal-e2e\.mjs/);
  const setup = await readFile(new URL('../actions/setup-pi-build/action.yml', import.meta.url), 'utf8');
  assert.match(setup, /if: github\.job == 'computer-use-browser-refusal-e2e' && runner\.os == 'Linux'/);
  assert.match(setup, /sudo chmod go-w \/opt \/opt\/google[\s\S]*?sudo chmod -R go-w \/opt\/google\/chrome[\s\S]*?pnpm install --frozen-lockfile/);
});

test('keeps the base workflow Perception fetch command callable without a destination', () => {
  const script = new URL('../../packages/pi-computer-use/scripts/fetch-perception.mjs', import.meta.url);
  assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '--eval', `
    process.argv[2] = 'darwin-arm64';
    globalThis.fetch = async () => ({ ok: false, status: 503 });
    await import(${JSON.stringify(script.href)});
  `], { stdio: 'pipe' }), (error) => {
    assert.match(error.stderr.toString(), /Cua Perception download failed \(503\)/);
    return true;
  });
});

test('runs model-backed computer-use E2E on Linux, macOS, and Windows', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const matrixJob = workflow.slice(workflow.indexOf('  extension-tool-matrix:'));
  const scenarios = selectIntegrationMatrix(['packages/pi-computer-use/src/index.ts'])
    .map(({ extension, scenario }) => [extension, scenario]);

  assert.deepEqual(scenarios, expectedComputerUseScenarios);
  const macos = fullMatrix.find(({ extension, scenario }) => extension === 'pi-computer-use' && scenario === 'macos');
  // No tools allowlist: deferred-group narrowing keeps the target invisible
  // until the model activates diagnostics via computer_use_tools.
  assert.equal(macos.tools, undefined);
  assert.equal(fullMatrix.find(({ extension, scenario }) => extension === 'pi-computer-use' && scenario === 'linux').tools, undefined);
  assert.match(macos.prompt, /computer_use_tools with group=diagnostics/);
  assert.match(macos.prompt, /prompt=false/);
  assert.equal(macos.assert_tool, 'computer_use_check_permissions');
  assert.equal(macos.assert_tool_count, 1);
  assert.equal(macos.allow_tool_error, true);
  assert.equal(macos.assert_pattern, 'permissions_pending');
  assert.doesNotMatch(matrixJob, /matrix\.runner/);
  assert.match(matrixJob, /matrix\.scenario == 'macos' && 'macos-15'/);
  assert.match(matrixJob, /matrix\.scenario == 'windows' && 'windows-2025'/);
  assert.match(matrixJob, /defaults:\s+run:\s+shell: bash/);
  assert.match(matrixJob, /build: \$\{\{ matrix\.extension != 'pi-computer-use' && 'true' \|\| 'false' \}\}/);
  assert.match(matrixJob, /pnpm --filter @amaster\.ai\/pi-shared build/);
  assert.match(matrixJob, /pnpm --filter @amaster\.ai\/pi-computer-use build/);
  assert.match(matrixJob, /RUNNER_TEMP="\$\{RUNNER_TEMP\/\/\\\\\/\/\}"/);
  assert.match(matrixJob, /--argjson allow_error/);
  assert.match(matrixJob, /Run extension prompt \(Stage C\)/);
  // --tools is conditional so entries without an allowlist get the full surface.
  assert.match(matrixJob, /if \[ -n '\$\{\{ matrix\.tools \}\}' \]/);
  // bash 3.2 (macOS runner) rejects empty-array expansion under set -u.
  assert.match(matrixJob, /\$\{tools_args\[@\]\+"\$\{tools_args\[@\]\}"\}/);
});

test('runs browser-use E2E on the full surface with a deferred-group activation step', async () => {
  const basic = fullMatrix.find(
    ({ extension, scenario }) => extension === 'pi-browser-use' && !scenario,
  );
  assert.equal(basic.tools, undefined);
  assert.match(basic.prompt, /browser_tools with group=network/);
  assert.equal(basic.assert_tool, 'browser_list_network_requests');
  assert.equal(basic.assert_tool_pattern, 'example\\.com');

  const screenshot = fullMatrix.find(
    ({ extension, scenario }) => extension === 'pi-browser-use' && scenario === 'screenshot',
  );
  assert.equal(screenshot.tools, undefined);
});

test('runs video composition E2E on Linux, macOS, and Windows', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const setup = await readFile(new URL('../actions/setup-pi-build/action.yml', import.meta.url), 'utf8');
  const matrixJob = workflow.slice(workflow.indexOf('  extension-tool-matrix:'));
  const scenarios = selectIntegrationMatrix(['packages/pi-video-gen/src/index.ts'])
    .map(({ extension, scenario }) => [extension, scenario]);

  assert.deepEqual(scenarios, expectedVideoGenScenarios);
  assert.match(matrixJob, /matrix\.scenario == 'macos' && 'macos-15'/);
  assert.match(matrixJob, /matrix\.scenario == 'windows' && 'windows-2025'/);
  assert.match(matrixJob, /name: pi-video-gen-preview-promo-\$\{\{ matrix\.scenario \}\}/);
  assert.match(setup, /if \[ "\$RUNNER_OS" = "Windows" \]; then/);
  assert.match(setup, /"\$BIN_DIR\/ffmpeg\$EXE_SUFFIX"/);
  assert.match(setup, /"\$BIN_DIR\/ffprobe\$EXE_SUFFIX"/);
  assert.match(matrixJob, /PI_E2E_CLI="\$\(npm root --global\)\/@earendil-works\/pi-coding-agent\/dist\/cli\.js"/);
  assert.match(matrixJob, /const child = spawn\(\s*process\.execPath,\s*\[\s*process\.env\.PI_E2E_CLI,/);
});

test('loads pi-telemetry for every model-backed integration run', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const smoke = workflow.slice(workflow.indexOf('  pi-runtime-smoke:'), workflow.indexOf('  extension-tool-matrix:'));
  const matrix = workflow.slice(workflow.indexOf('  extension-tool-matrix:'));
  assert.match(smoke, /pi install "\.\/packages\/pi-telemetry"/);
  assert.match(smoke, /LANGFUSE_PUBLIC_KEY: \${{ secrets\.LANGFUSE_PUBLIC_KEY }}/);
  assert.match(smoke, /PHOENIX_API_KEY: \${{ secrets\.PHOENIX_API_KEY }}/);
  assert.match(smoke, /PHOENIX_COLLECTOR_ENDPOINT: \${{ secrets\.PHOENIX_COLLECTOR_ENDPOINT }}/);
  assert.match(smoke, /PHOENIX_API_KEY and PHOENIX_COLLECTOR_ENDPOINT are required for Stage B telemetry/);
  assert.match(smoke, /"projectName": "\\\$\{PHOENIX_PROJECT_NAME\}"/);
  assert.match(matrix, /pi install "\.\/packages\/pi-telemetry"/);
  assert.match(matrix, /LANGFUSE_PUBLIC_KEY: \${{ secrets\.LANGFUSE_PUBLIC_KEY }}/);
  assert.match(matrix, /PHOENIX_API_KEY: \${{ secrets\.PHOENIX_API_KEY }}/);
  assert.match(matrix, /PHOENIX_COLLECTOR_ENDPOINT: \${{ secrets\.PHOENIX_COLLECTOR_ENDPOINT }}/);
  assert.match(workflow, /PHOENIX_PROJECT_NAME: \$\{\{ vars\.PHOENIX_PROJECT_NAME \|\| 'github-pi' \}\}/);
  assert.match(matrix, /"phoenix": \{\s*"enabled": true,\s*"endpoint": "\\\$\{PHOENIX_COLLECTOR_ENDPOINT\}"/);
  assert.match(matrix, /"projectName": "\\\$\{PHOENIX_PROJECT_NAME\}"/);
  assert.doesNotMatch(matrix, /ci-phoenix-(?:probe|smoke)|PHOENIX_PROJECT(?!_NAME)/);
  assert.match(matrix, /name: Verify Phoenix trace \(pi-telemetry only\)/);
  assert.match(matrix, /node \.github\/scripts\/telemetry-phoenix-verify\.mjs/);
  assert.match(matrix, /PHOENIX_API_KEY and PHOENIX_COLLECTOR_ENDPOINT are required for every model-backed E2E run/);
  assert.doesNotMatch(matrix, /matrix\.extension == 'pi-telemetry' && secrets\.LANGFUSE/);
});

test('enables the local fetch fallback in the DeepSeek web-access scenario', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const deepseek = workflow.slice(
    workflow.indexOf('if [ "${{ matrix.provider }}" = "deepseek" ]'),
    workflow.indexOf('elif [ "${{ matrix.provider }}" = "dashscope" ]'),
  );
  assert.match(deepseek, /"fetch": \{\s*"summary": \{/);
});

test('keeps the standard image E2E when pi-image-gen changes', () => {
  const selected = selectIntegrationMatrix(['packages/pi-image-gen/src/index.ts']);
  assert.deepEqual(selected.map(({ extension, provider }) => [extension, provider]), [
    ['pi-image-gen', undefined],
  ]);
});

test('routes browser lifecycle scripts and shared fixtures to browser integration', () => {
  for (const file of ['.github/scripts/browserless-session-e2e.mjs', 'tests/browser-session-e2e.mjs', 'tests/fixtures/browser-session-harness.mjs']) {
    assert.ok(selectIntegrationMatrix([file]).some(({ extension }) => extension === 'pi-browser-use'), file);
  }
});

test('can isolate manual Browserless session runs while preserving the shared approval gate', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  assert.match(workflow, /workflow_dispatch:\s+inputs:\s+browser_session_only:[\s\S]*?type: boolean/);
  for (const name of ['computer-use-platform-e2e', 'computer-use-browser-refusal-e2e', 'pi-runtime-smoke']) {
    const job = workflow.slice(workflow.indexOf(`  ${name}:`)).split(/\n  [\w-]+:/)[0];
    assert.match(job, /!inputs\.browser_session_only/);
  }
  const job = workflow.slice(workflow.indexOf('  browserless-session-e2e:'), workflow.indexOf('  pi-runtime-smoke:'));
  assert.match(job, /needs: \[detect-extension-matrix, integration-approval, extension-tool-matrix\]/);
  assert.match(job, /always\(\) && !cancelled\(\)/);
  assert.match(job, /needs\.integration-approval\.result == 'success'/);
  assert.match(job, /needs\.detect-extension-matrix\.result == 'success'/);
  assert.doesNotMatch(job, /!inputs\.browser_session_only/);
  const matrix = workflow.slice(workflow.indexOf('  extension-tool-matrix:'));
  assert.match(job, /concurrency:\s+group: browserless-cloud\s+queue: max/);
  assert.match(matrix, /concurrency:\s+group: \$\{\{ matrix\.extension == 'pi-browser-use' && 'browserless-cloud' \|\| format\('extension-\{0\}-\{1\}', github\.run_id, strategy\.job-index\) \}\}\s+queue: max/);
  assert.doesNotMatch(matrix, /!inputs\.browser_session_only/);
  assert.match(workflow, /BROWSER_SESSION_ONLY: \$\{\{ inputs\.browser_session_only \}\}/);
  const invocation = matrix.slice(matrix.indexOf('          # Run the two model-backed'), matrix.indexOf('          # Provider-backed scenarios'))
    .replaceAll('${{ matrix.extension }}', 'pi-browser-use').replaceAll('${{ matrix.scenario }}', 'session');
  const runStep = matrix.slice(matrix.indexOf('      - name: Run extension prompt'));
  const browserBranch = runStep.indexOf('browser-session-model-e2e.mjs');
  const phoenixGuard = runStep.indexOf('required for every model-backed E2E run');
  assert.ok(browserBranch > 0 && phoenixGuard > 0 && browserBranch < phoenixGuard, 'browser-session branch must precede the Phoenix credential guard');
  for (const code of [0, 7]) {
    const run = () => execFileSync('bash', ['-c', `set -euo pipefail\nnode() { echo "$*"; return ${code}; }\n${invocation}\nexit 99`], { encoding: 'utf8', stdio: 'pipe' });
    if (code === 0) assert.equal(run().trim(), '.github/scripts/browser-session-model-e2e.mjs');
    else assert.throws(run, error => error.status === code);
  }
});

test('checks generated image files even when the event stream contains diagnostics', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const assertion = workflow.slice(workflow.indexOf('          # Image generation may'), workflow.indexOf('          # pi-goal: prove'))
    .replaceAll('${{ matrix.extension }}', 'pi-image-gen');
  const home = await mkdtemp(tmpdir() + '/pi-image-gen-ci-');
  try {
    const path = home + '/result.png';
    writeFileSync(path, 'fixture');
    const run = (file, isError) => {
      const event = JSON.stringify({ type: 'tool_execution_end', toolName: 'image_generate', isError, result: { details: { images: [{ path: file }] } } });
      return execFileSync('bash', ['-ec', assertion], { encoding: 'utf8', stdio: 'pipe', env: {
        PATH: process.env.PATH, RUNNER_TEMP: home, GITHUB_WORKSPACE: home,
        output: `[pi-telemetry] export failed\n${event}`, EVENTS_JSON: event,
      } });
    };
    assert.match(run(path, false), /Verified 1 image file/);
    assert.throws(() => run(path, true));
    assert.throws(() => run(home + '/missing.png', false));
  } finally {
    await rm(home, { recursive: true });
  }
});

test('checks screenshot tool results even when stderr diagnostics are mixed into the event stream', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const scenario = fullMatrix.find(({ extension, scenario }) => extension === 'pi-browser-use' && scenario === 'screenshot');
  assert.equal(scenario.assert_tool, 'browser_take_screenshot');
  assert.equal(scenario.assert_tool_count, 1);
  assert.notEqual(scenario.assert_visual_analysis, true);
  const assertion = workflow.slice(workflow.indexOf('          # Cases with assert_tool'), workflow.indexOf('          # Image generation may'))
    .replace(/\$\{\{ matrix\.(assert_tool_pattern \|\| matrix\.assert_pattern|assert_tool_count \|\| 0|assert_tool_count|allow_tool_error \|\| false|allow_tool_error|assert_tool) \}\}/g, (_, key) => String(scenario[key.split(' || ')[0]] ?? (key === 'allow_tool_error || false' ? 'false' : '')));
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
  const text = { type: 'text', text: 'Took a screenshot of the current page’s viewport.' };
  for (const item of [image, { ...image, data: '' }, { ...image, mimeType: 'text/plain' }, text]) {
    const event = { type: 'tool_execution_end', toolName: scenario.assert_tool, isError: false, result: { content: [item] } };
    const events = JSON.stringify({ type: 'tool_execution_start', toolName: scenario.assert_tool }) + '\n' + JSON.stringify(event);
    const run = () => execFileSync('bash', ['-c', assertion], { encoding: 'utf8', stdio: 'pipe', env: {
      PATH: process.env.PATH, output: `[pi-telemetry] export completed\n${events}\nstartup diagnostic`, EVENTS_JSON: events,
    } });
    if (item === image) assert.doesNotThrow(run);
    else assert.throws(run);
  }
});

test('checks the exact expected macOS permission error from the tool rather than assistant wording', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const scenario = fullMatrix.find(({ extension, scenario }) => extension === 'pi-computer-use' && scenario === 'macos');
  const assertion = workflow.slice(workflow.indexOf('          # Assert: prefer'), workflow.indexOf('          # Image generation may'))
    .replace(/\$\{\{ matrix\.([^}]+?) \}\}/g, (_, expression) => {
      const [key, fallback] = expression.split(' || ');
      return String(scenario[key] ?? (fallback?.startsWith('matrix.') ? scenario[fallback.slice(7)] : fallback) ?? '');
    });
  for (const [code, modelFailed] of [['permissions_pending', false], ['unexpected_failure', false], ['permissions_pending', true]]) {
    const events = [
      {type: 'tool_execution_start', toolName: scenario.assert_tool},
      {type: 'tool_execution_end', toolName: scenario.assert_tool, isError: true, result: {isError: true, content: [{type:'text',text:code}]}},
      {type:'message_end',message:{role:'assistant',stopReason:modelFailed?'error':'stop',content:[]}},
    ].map((event) => JSON.stringify(event)).join('\n');
    const run = () => execFileSync('bash', ['-c', assertion], {stdio:'pipe',env:{PATH:process.env.PATH,EVENTS_JSON:events,ASSISTANT_TEXT:code==='permissions_pending'?'The permission gate is pending.':'permissions_pending',output:events}});
    if (code === 'permissions_pending' && !modelFailed) assert.doesNotThrow(run);
    else assert.throws(run);
  }
});

test('omits Seedream even from manual full runs while its route is unavailable', () => {
  const manual = selectIntegrationMatrix([], { forceAll: true });
  assert.equal(manual.some(entry => entry.provider === 'seedream-lite'), false);
  assert.ok(manual.some(entry => entry.extension === 'pi-image-gen' && !entry.provider));
});

test('selects a separate Langfuse hierarchy scenario', () => {
  const selected = selectIntegrationMatrix(['packages/pi-telemetry/src/extension.ts']);
  assert.deepEqual(
    selected.map(({ extension, scenario }) => [extension, scenario]),
    [
      ['pi-telemetry', undefined],
      ['pi-telemetry', 'hierarchy'],
      ['pi-telemetry', 'redacted'],
    ],
  );
});

test('routes companion packages and package-specific integration tests', () => {
  assert.deepEqual(
    selectIntegrationMatrix(['packages/pi-memory-mem0/src/index.ts']).map(({ extension }) => extension),
    ['pi-memory', 'pi-memory-mem0'],
  );
  assert.deepEqual(
    selectIntegrationMatrix(['.github/scripts/pi-memory-snapshot-e2e.mjs']).map(({ extension }) => extension),
    ['pi-memory'],
  );
  for (const file of ['tests/computer-use-owner-exit.mjs', 'tests/computer-use-driver-e2e.mjs', 'tests/computer-use-browser-refusal-e2e.mjs', '.github/scripts/computer-use-driver-e2e.mjs', '.github/scripts/computer-use-owner-exit.mjs', '.github/scripts/computer-use-perception-e2e.mjs', '.github/scripts/fixtures/computer-use-perception.png', 'packages/pi-computer-use/scripts/fetch-perception.mjs', '.github/scripts/fixtures/computer-use-perception-release.json']) {
    assert.deepEqual(
      selectIntegrationMatrix([file]).map(({ extension, scenario }) => [extension, scenario]),
      expectedComputerUseScenarios,
    );
  }
});

test('runs the full matrix for shared and integration infrastructure changes', () => {
  for (const file of [
    'packages/shared/src/settings.ts',
    '.github/workflows/integration.yml',
    '.github/actions/setup-pi-build/action.yml',
    '.github/scripts/integration-matrix.mjs',
    'pnpm-lock.yaml',
  ]) {
    assert.deepEqual(selectIntegrationMatrix([file]), fullMatrix, file);
  }
  assert.deepEqual(selectIntegrationMatrix([], { forceAll: true }), fullMatrix);
});

test('skips Stage C when no tested extension changed', () => {
  assert.deepEqual(selectIntegrationMatrix(['README.md']), []);
  assert.deepEqual(
    selectIntegrationMatrix(['packages/pi-telemetry/src/extension.ts']).map(({ extension }) => extension),
    ['pi-telemetry', 'pi-telemetry', 'pi-telemetry'],
  );
  for (const script of ['telemetry-langfuse-verify.mjs', 'telemetry-phoenix-verify.mjs']) {
    assert.deepEqual(
      selectIntegrationMatrix([`.github/scripts/${script}`]).map(({ extension }) => extension),
      ['pi-telemetry', 'pi-telemetry', 'pi-telemetry'],
    );
  }
});


test('threads the integration model through generated configs and skill evaluation', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const skillEval = await readFile(new URL('../workflows/skill-eval.yml', import.meta.url), 'utf8');
  for (const source of [workflow, skillEval]) {
    assert.ok(source.includes("vars.PI_INTEGRATION_MODEL || secrets.PI_INTEGRATION_MODEL || 'deepseek-v4-flash'"));
  }
  assert.doesNotMatch(workflow, /--model deepseek-v4-flash|"model": "deepseek-v4-flash"/);
  const documents = [...workflow.matchAll(/(cat|jq '[^']+') > "\$PI_CODING_AGENT_DIR\/(models|settings)\.json" <<EOF\n([\s\S]*?)\n          EOF/g)];
  assert.equal(documents.length, 4);
  for (const model of ['deepseek-flash', 'deepseek-v4-flash', 'glm-5.3-flash', 'custom-model']) {
    const configs = documents.map(([, command, kind, body]) => [kind, JSON.parse(execFileSync('bash', ['-c', `${command} <<EOF\n${body}\nEOF`], {
      encoding: 'utf8', env: { PATH: process.env.PATH, PI_INTEGRATION_MODEL: model, WEB_ACCESS_SETTINGS: '{}', IMAGE_GEN_MODEL: 'image-model', INCLUDE_PAYLOADS_JSON: 'true', RUNNER_TEMP: '/tmp/pi-integration-config-test' },
    }))]);
    for (const [, config] of configs.filter(([kind]) => kind === 'models')) {
      assert.equal(config.providers['deepseek-integration'].models[0].id, model);
      assert.equal(config.providers['deepseek-integration'].models[0].maxTokens, 131072);
    }
    const settings = configs.filter(([kind]) => kind === 'settings')[1][1];
    const visionModels = configs.filter(([kind]) => kind === 'models')[1][1].providers['deepseek-integration'].models;
    assert.equal(visionModels.filter((entry) => entry.id === model).length, 1);
    assert.equal(visionModels.find((entry) => entry.id === 'deepseek-flash').maxTokens, 131072);
    assert.deepEqual(visionModels.find((entry) => entry.id === 'deepseek-flash').input, ['text', 'image']);
    assert.equal(settings['pi-goal'].model.model, model);
    assert.equal(settings['pi-memory-mem0'].oss.llm.config.model, model);
    assert.equal(settings['pi-memory-mem0'].oss.embedder.config.model, 'text-embedding-v4');
    assert.equal(settings['pi-browser-use'].visionModel.model, 'deepseek-flash');
    // Non-redacted legs keep payloads on; the redacted scenario flips this to
    // false in the workflow before the heredoc runs.
    assert.equal(settings['pi-telemetry'].includePayloads, true);
    assert.deepEqual(settings['pi-telemetry'].phoenix, {
      enabled: true,
      endpoint: '${PHOENIX_COLLECTOR_ENDPOINT}',
      apiKey: '${PHOENIX_API_KEY}',
      projectName: '${PHOENIX_PROJECT_NAME}',
    });
    assert.equal(settings['pi-telemetry'].phoenix.projectName, '${PHOENIX_PROJECT_NAME}');
  }
});

test('selects the real Pi model session scenario for browser code and model test changes', () => {
  for (const file of ['packages/pi-browser-use/src/adapter.ts', '.github/scripts/browser-session-model-e2e.mjs']) {
    const scenarios = selectIntegrationMatrix([file]);
    assert.ok(scenarios.some(({ extension, scenario }) => extension === 'pi-browser-use' && scenario === 'session'));
  }
  const sessionOnly = selectIntegrationMatrix([], { forceAll: true, browserSessionOnly: true });
  assert.equal(sessionOnly.length, 1);
  assert.equal(sessionOnly[0].extension, 'pi-browser-use');
  assert.equal(sessionOnly[0].scenario, 'session');
});

test('runs each telemetry backend assertion after a completed prompt even if another assertion fails', async () => {
  const workflow = await readFile(new URL('../workflows/integration.yml', import.meta.url), 'utf8');
  const prompt = workflow.slice(workflow.indexOf('      - name: Run extension prompt (Stage C)'));
  assert.match(prompt, /id: extension_prompt/);
  for (const backend of ['Langfuse', 'Phoenix']) {
    const start = workflow.indexOf(`      - name: Verify ${backend} trace`);
    const step = workflow.slice(start, workflow.indexOf('      - name:', start + 1));
    assert.match(step, /!cancelled\(\)/);
    assert.match(step, /steps\.extension_prompt\.outcome == 'success'/);
    assert.match(step, /steps\.extension_prompt\.outcome == 'failure'/);
  }
});

test('uses the same completion acknowledgement throughout the nested hierarchy probe', async () => {
  const hierarchy = fullMatrix.find((entry) => entry.extension === 'pi-telemetry' && entry.scenario === 'hierarchy');
  const script = await readFile(new URL('./telemetry-subagent.sh', import.meta.url), 'utf8');
  assert.equal(hierarchy.assert_pattern, 'SUBAGENT-READY');
  assert.ok(hierarchy.prompt.endsWith(`single word ${hierarchy.assert_pattern}.`));
  assert.doesNotMatch(script, /HIERARCHY-CHILD-READY/);
});

test('approval links only fill missing gates and rejection only closes this run’s pending gates', async () => {
  const workflow = await readFile(new URL('../workflows/fork-integration.yml', import.meta.url), 'utf8');
  assert.match(workflow, /declined:[\s\S]*needs.waiting.result != 'skipped' && needs.approve.result != 'success'/);
  const progress = workflow.split('run: &progress |\n')[1].split('\n\n')[0];
  const url = 'https://github.com/org/pi/actions/runs/84';
  const publish = (job, statuses) => execFileSync('bash', ['-ec', `
    gh() {
      case "$*" in
        *commits/*) echo "$STATUSES" ;;
        *statuses/*) echo "$*" ;;
        *) exit 2 ;;
      esac
    }
  ` + progress], {
    encoding: 'utf8', env: {
      PATH: process.env.PATH, SHA: 'a'.repeat(40), GITHUB_REPOSITORY: 'org/pi', GITHUB_JOB: job,
      GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '84', STATUSES: JSON.stringify([{ statuses }]),
    },
  });
  const waiting = publish('waiting', []);
  assert.equal(waiting.match(/state=pending/g).length, 2);
  assert(waiting.includes('Waiting for maintainer approval -f target_url=' + url));
  const cli = { context: 'CLI integration gate', state: 'success', target_url: url };
  const roam = { context: 'Roam integration gate', state: 'pending', target_url: url + '2' };
  assert.equal(publish('waiting', [cli, roam]), '');
  assert.equal(publish('declined', [cli, roam]), '');
  assert.match(publish('declined', [cli, { ...roam, target_url: url }]), /context=Roam integration gate .*state=error/);
});

test('only successful local checks on the latest successful matching fork run are reused', async () => {
  const workflow = await readFile(new URL('../workflows/fork-integration.yml', import.meta.url), 'utf8');
  const local = workflow.split('      - id: local')[1].split('run: |\n')[1].split('\n\n')[0];
  const current = { id: 42, head_repository: { full_name: 'fork/pi' }, head_sha: 'head', run_number: 4, conclusion: 'success' };
  const passed = (extra) => execFileSync('bash', ['-eo', 'pipefail', '-c', `
    GITHUB_OUTPUT=$(mktemp "$TMPDIR/pi-fork-review-XXXXXXXX")
    trap 'rm -f "$GITHUB_OUTPUT"' EXIT
    gh() {
      case "$*" in
        *pulls/*) echo fork/pi ;;
        *roam-integration.yml/runs*) echo "$RUNS" ;;
        *runs/42/jobs*) echo "$JOBS" ;;
        *) exit 2 ;;
      esac
    }
    ${local}
    cat "$GITHUB_OUTPUT"
  `], {
    encoding: 'utf8', env: {
      PATH: process.env.PATH, SHA: 'head', PR: '430', GITHUB_REPOSITORY: 'org/pi', TMPDIR: tmpdir(),
      RUNS: JSON.stringify({ workflow_runs: [current, { ...current, id: 43, run_number: 5, ...extra }] }),
      JOBS: JSON.stringify([{ jobs: [
        { name: 'Local E2E (pi-task-scheduler)', conclusion: 'success' },
        { name: 'Local E2E (pi-security)', conclusion: 'skipped' },
        { name: 'Live E2E (pi-memory)', conclusion: 'success' },
      ] }]),
    },
  });
  assert.equal(passed({ head_sha: 'old' }), 'passed=["pi-task-scheduler"]\n');
  assert.equal(passed({ head_repository: { full_name: 'other/pi' } }), 'passed=["pi-task-scheduler"]\n');
  assert.equal(passed({ conclusion: null }), '');
  assert.equal(passed({ conclusion: 'failure' }), '');
});
