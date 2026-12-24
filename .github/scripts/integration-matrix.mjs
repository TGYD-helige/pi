#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const computerUseE2E = {
  extension: 'pi-computer-use',
  // No tools allowlist: the deferred-group narrowing itself keeps
  // health_report/check_permissions invisible until the model activates the
  // diagnostics group via computer_use_tools, so a passing assertion proves
  // the activation loop under a realistic full tool surface.
  prompt:
    'Step 1 — call computer_use_tools with group=diagnostics to activate the diagnostics tool group. Step 2 — call computer_use_health_report exactly once with include=[binary_version, platform_supported, session_active]. Report the schema version, platform, driver version, and overall status.',
  assert_pattern: '(schema_version|driver_version|overall)',
  assert_tool: 'computer_use_health_report',
};

const videoGenE2E = {
  extension: 'pi-video-gen',
  tools: 'video_compose',
  assert_pattern: 'Promo video ready:',
};

export const fullMatrix = [
  {
    extension: 'pi-channels',
    tools: 'notify',
    prompt: 'Use the notify tool with action=list-adapters to list registered channel adapters, then tell me how many you found. Use the tool exactly once.',
    assert_pattern: '(adapter|adapters|0|no )',
  },
  {
    extension: 'pi-memory',
    tools: 'memory_add,memory_read',
    // The closing statement gives mem0's fact extraction something explicit to
    // catch — the captured turn pair feeds the extractor, and "my X is Y"
    // phrasing is what it reliably keeps. "codeword" avoids the credential
    // redaction patterns (token/api_key) in the capture path.
    prompt: 'Step 1 — call memory_add with target=memory and content=ci-probe=alpha. Step 2 — call memory_read with target=memory and quote the saved entry verbatim. Use each tool exactly once. A fact about me: my CI probe codeword is ci-mem0-alpha-7749.',
    assert_pattern: 'ci-probe=alpha',
  },
  {
    extension: 'pi-memory-mem0',
    tools: 'mem0_memory',
    // Standalone mem0 job, default memoryMode=hybrid: the mem0_memory tool is
    // registered (active side, asserted here) while turn_end capture keeps
    // writing to the embedded store (passive side, asserted by the sqlite
    // verify steps). "codeword" avoids the capture-path credential redaction.
    // The trailing "my X is Y" fact gives the passive extractor something to
    // keep — bare instructions extract nothing.
    prompt: 'Step 1 — call mem0_memory with action=add and content="my CI probe codeword is ci-mem0-active-3315". Step 2 — call mem0_memory with action=search and query="CI probe codeword", then quote the codeword you found. Use the tool exactly once per step. A fact about me: my CI probe codeword is ci-mem0-active-3315.',
    assert_pattern: 'ci-mem0-active',
    assert_tool: 'mem0_memory',
    assert_tool_pattern: 'ci-mem0-active',
  },
  {
    extension: 'pi-task-scheduler',
    tools: 'scheduler_list',
    prompt: 'Use the scheduler_list tool exactly once to list scheduled tasks, then tell me how many tasks there are.',
    assert_pattern: '(0|task|tasks|empty|none)',
  },
  {
    ...computerUseE2E,
    scenario: 'linux',
  },
  {
    ...computerUseE2E,
    scenario: 'macos',
    prompt:
      'Step 1 — call computer_use_tools with group=diagnostics to activate the diagnostics tool group. Step 2 — call computer_use_check_permissions exactly once with prompt=false. Report the Accessibility and Screen Recording statuses.',
    assert_pattern: 'permissions_pending',
    assert_tool: 'computer_use_check_permissions',
    assert_tool_count: 1,
    allow_tool_error: true,
  },
  {
    ...computerUseE2E,
    scenario: 'windows',
  },
  {
    extension: 'pi-goal',
    tools: 'write',
    prompt: 'Create a file at /tmp/pi-goal-ci.txt containing exactly the line: integration test complete',
    assert_pattern: 'integration test complete',
  },
  {
    extension: 'pi-teamwork',
    tools: 'workspace_list',
    prompt: 'Use workspace_list to fetch teamwork workspaces, then tell me the names of the workspaces. Call the tool exactly once.',
    assert_pattern: '(workspace|name|id)',
  },
  // Temporarily disabled until the integration gateway supports DeepSeek Search/Fetch APIs.
  // {
  //   extension: 'pi-web-access',
  //   provider: 'deepseek',
  //   tools: 'web_search,web_fetch',
  //   prompt: "Step 1 — use web_search exactly once with query='DeepSeek API documentation'. Step 2 — use web_fetch exactly once on https://example.com. Report the search provider and fetched page title in one sentence.",
  //   assert_pattern: 'Example Domain',
  //   assert_tool: 'web_search',
  //   assert_tool_pattern: 'Web Search Results.*deepseek',
  //   assert_tool_count: 1,
  // },
  {
    extension: 'pi-web-access',
    provider: 'firecrawl',
    tools: 'web_search,web_fetch',
    prompt: "Step 1 — use web_search once with query='Firecrawl web scraping API'. Step 2 — use web_fetch once on https://docs.firecrawl.dev/. Report the search result count and the fetched page title in one sentence.",
    assert_pattern: '(firecrawl|scrap|crawl|docs|title|result)',
  },
  {
    extension: 'pi-web-access',
    provider: 'dashscope',
    tools: 'web_search',
    prompt: "Use web_search exactly once with query='Qwen3.8 Max model release'. Report the search provider and one source URL in one sentence.",
    assert_pattern: '(dashscope|http|source|search)',
    assert_tool: 'web_search',
    assert_tool_pattern: 'Web Search Results.*dashscope',
    assert_tool_count: 1,
  },
  {
    extension: 'pi-web-access',
    provider: 'unsplash',
    tools: 'image_search',
    prompt: "Use image_search exactly once with query='mountain landscape'. Report one image URL from the results.",
    assert_pattern: '(unsplash|http|image)',
    assert_tool: 'image_search',
    assert_tool_pattern: 'Image Search Results.*unsplash',
    assert_tool_count: 1,
  },
  {
    extension: 'pi-image-gen',
    tools: 'image_generate',
    prompt: "Use image_generate to generate a test image with prompt 'a solid red square'. Report the generated file path.",
    assert_pattern: '(image|generated|.png|.jpg|.webp|pi-images)',
  },
  {
    extension: 'pi-image-gen',
    provider: 'seedream-lite',
    tools: 'image_generate',
    prompt: "Call image_generate exactly once with prompt 'a solid red square'. Omit the size and model parameters so the configured Seedream defaults are used. Report the generated file path.",
    assert_pattern: '(image|generated|.png|.jpg|.webp|pi-images)',
    assert_tool: 'image_generate',
    assert_tool_count: 1,
  },
  { ...videoGenE2E, scenario: 'linux' },
  { ...videoGenE2E, scenario: 'macos' },
  { ...videoGenE2E, scenario: 'windows' },
  {
    extension: 'pi-telemetry',
    tools: 'bash',
    // pi-telemetry is passive — the tool calls are just the vehicle. The real
    // assertions are the Langfuse and Phoenix verify steps in integration.yml,
    // which poll the same run's trace and check it holds a chat-turn root span,
    // both bash tool spans, main+subagent llm-generations, and a
    // 'subagent [ci-probe]' span. The second bash call spawns a nested pi
    // (.github/scripts/telemetry-subagent.sh) which inherits the
    // PI_TELEMETRY_* env the parent extension set on `input`, so its
    // telemetry lands in the same trace as subagent events.
    prompt: 'Step 1 — use the bash tool exactly once to run: echo ci-langfuse-probe parent. Wait for that tool result before requesting the next tool call; do not run the two calls in parallel. Step 2 — use the bash tool exactly once to run: bash .github/scripts/telemetry-subagent.sh. Then reply with the single word TELEMETRY-E2E-DONE.',
    assert_pattern: 'TELEMETRY-E2E-DONE',
  },
  {
    extension: 'pi-telemetry',
    scenario: 'hierarchy',
    tools: 'bash',
    prompt: 'For hierarchy probe ci-langfuse-probe, use the bash tool exactly once to run: bash .github/scripts/telemetry-subagent.sh hierarchy. Then reply with the single word SUBAGENT-READY.',
    assert_pattern: 'SUBAGENT-READY',
  },
  {
    extension: 'pi-telemetry',
    scenario: 'redacted',
    tools: 'bash',
    // Runs with includePayloads: false (the settings write in integration.yml
    // flips it for this scenario). The Langfuse and Phoenix verify steps assert
    // the privacy contract from issue #197: the trace is complete, but no
    // observation carries the prompt, tool args/output, or model I/O — nothing
    // containing the codeword may leave the process.
    prompt: 'Step 1 — use the bash tool exactly once to run: echo ci-langfuse-probe redacted. Then reply with the single word TELEMETRY-REDACTED-DONE.',
    assert_pattern: 'TELEMETRY-REDACTED-DONE',
  },
  {
    extension: 'pi-browser-use',
    // No tools allowlist: the run exercises the real surface — core tools for
    // the page loop, then a deferred-group activation (network) via
    // browser_tools before browser_list_network_requests becomes callable.
    prompt:
      'Step 1 — use browser_list_pages to get the current pageId, pass it to browser_navigate_page to go to https://example.com, then pass it to browser_take_snapshot and note the page title. Step 2 — call browser_tools with group=network to activate the network tool group, then call browser_list_network_requests with the same pageId. Finally report the page title and the requested URLs.',
    assert_pattern: 'Example Domain',
    assert_tool: 'browser_list_network_requests',
    assert_tool_pattern: 'example\\.com',
  },
  {
    extension: 'pi-browser-use',
    scenario: 'screenshot',
    prompt: 'Use browser_list_pages first to get the current pageId. Pass that pageId to browser_evaluate_script with this function parameter exactly: () => { document.title = "Screenshot fixture"; document.documentElement.style.cssText = "height:100%;margin:0"; document.body.style.cssText = "height:100%;margin:0;display:grid;place-items:center;background:#1457d9;color:white;font-family:sans-serif"; const heading = document.createElement("h1"); heading.textContent = "VISUAL CHECK 7391"; heading.style.cssText = "font-size:64px;letter-spacing:.08em"; document.body.replaceChildren(heading); return document.title; }. Then pass the same pageId to browser_analyze_screenshot exactly once and ask it to report the exact large heading plus the dominant background color. Return its visual findings.',
    assert_pattern: '(VISUAL CHECK 7391|blue|#1457d9)',
    assert_tool: 'browser_analyze_screenshot',
    assert_tool_pattern: '(VISUAL CHECK 7391[\\s\\S]*(blue|#1457d9)|(blue|#1457d9)[\\s\\S]*VISUAL CHECK 7391)',
    assert_tool_count: 1,
  },
  {
    extension: 'pi-browser-use',
    scenario: 'session',
  },
];

const fullRunPaths = [
  /^packages\/shared\//,
  /^\.github\/workflows\/integration\.yml$/,
  /^\.github\/actions\/setup-pi-build\//,
  /^\.github\/scripts\/integration-matrix(?:\.test)?\.mjs$/,
  /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig\.[^/]+)$/,
];
const packageAliases = new Map([['pi-memory-mem0', 'pi-memory']]);
const testedExtensions = new Set(fullMatrix.map((entry) => entry.extension));

export function selectIntegrationMatrix(changedFiles, { forceAll = false, browserSessionOnly = false } = {}) {
  if (browserSessionOnly) return fullMatrix.filter(entry => entry.extension === 'pi-browser-use' && entry.scenario === 'session');
  if (forceAll) return fullMatrix;
  if (changedFiles.some((file) => fullRunPaths.some((pattern) => pattern.test(file)))) {
    // Keep the standard image smoke test. Run the extra paid model only for image-gen changes or full manual runs.
    if (changedFiles.some(file => file.startsWith('packages/pi-image-gen/'))) return fullMatrix;
    return fullMatrix.filter(entry => entry.provider !== 'seedream-lite');
  }

  const selected = new Set();
  for (const file of changedFiles) {
    const packageName = /^packages\/([^/]+)\//.exec(file)?.[1];
    const extension = packageAliases.get(packageName) || packageName;
    if (testedExtensions.has(extension)) selected.add(extension);
    // A package with its own dedicated entry runs it alongside any aliased
    // companion job (pi-memory-mem0 runs both pi-memory and its own).
    if (testedExtensions.has(packageName)) selected.add(packageName);
    if (file.startsWith('tests/computer-use-') || file.startsWith('.github/scripts/computer-use-') || file.startsWith('.github/scripts/fixtures/computer-use-')) selected.add('pi-computer-use');
    if (file.startsWith('.github/scripts/telemetry-')) selected.add('pi-telemetry');
    if (file === '.github/scripts/pi-memory-snapshot-e2e.mjs') selected.add('pi-memory');
    if (file.startsWith('.github/scripts/browser-session-') || file === '.github/scripts/browserless-session-e2e.mjs' || file.startsWith('tests/browser-session-') || file.startsWith('tests/fixtures/browser-session-')) selected.add('pi-browser-use');
  }
  return fullMatrix.filter((entry) => selected.has(entry.extension));
}

function changedFiles(base, head, eventName) {
  const separator = eventName === 'pull_request' ? '...' : '..';
  return execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', `${base}${separator}${head}`], {
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
}

function run() {
  const eventName = process.env.GITHUB_EVENT_NAME || '';
  const base = process.env.INTEGRATION_BASE_SHA || '';
  const head = process.env.INTEGRATION_HEAD_SHA || '';
  const forceAll = eventName === 'workflow_dispatch' || !base || !head || /^0+$/.test(base);
  const files = forceAll ? [] : changedFiles(base, head, eventName);
  let include = selectIntegrationMatrix(files, { forceAll, browserSessionOnly: process.env.BROWSER_SESSION_ONLY === 'true' });
  // pull_request_target executes base YAML; it cannot run a newly added scenario.
  if (eventName === 'pull_request_target') {
    const workflow = execFileSync('git', ['show', `${process.env.GITHUB_WORKFLOW_SHA}:.github/workflows/integration.yml`], { encoding: 'utf8' });
    if (!workflow.includes('node .github/scripts/browser-session-model-e2e.mjs')) include = include.filter(entry => entry.extension !== 'pi-browser-use' || entry.scenario !== 'session');
  }
  const output = [`matrix=${JSON.stringify({ include })}`, `has_extensions=${include.length > 0}`].join('\n');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${output}\n`);
  else process.stdout.write(`${output}\n`);
  process.stderr.write(`Selected ${include.length}/${fullMatrix.length} extension E2E case(s) for ${files.length} changed file(s)\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();
