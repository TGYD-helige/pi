#!/usr/bin/env node
/**
 * pi-computer-use L3 eval: desktop task-completion rate, driven through the REAL
 * `pi` CLI. Same shape as the browser eval, one level lower: installs
 * pi-computer-use into an isolated pi config dir and runs each task in
 * computer/tasks.ts via `pi --mode json -p '<task>' --tools <allowlist>`, driving
 * real macOS apps through the cua-driver the extension bundles. Scoring is the
 * task's evidence-based verdict.
 *
 * REQUIRES: macOS, `pi` on PATH, the bundled cua-driver binary, a working
 * provider (--models <models.json> or --base-url + PI_INTEGRATION_API_KEY), and
 * Accessibility + Screen Recording granted to the process. Apps launch visibly
 * and receive synthetic input. Skips gracefully on non-macOS. See README.
 *
 * Usage:
 *   PI_INTEGRATION_BASE_URL=... PI_INTEGRATION_API_KEY=... \
 *     pnpm --filter @amaster.ai/pi-eval eval:computer -- --model deepseek-v4-flash
 *   # or with a ready models.json (what CI does):
 *   pnpm --filter @amaster.ai/pi-eval eval:computer -- --models /path/to/models.json
 */
import { once } from 'node:events';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  answerPreview,
  drivePrompt,
  type FailureMode,
  type Harness,
  type HarnessConfig,
  parseCommonArgs,
  setupHarness,
  toHarnessConfig,
} from '../src/pi-harness.js';
import { type Row, scoreTask, verdictPassed } from './score.js';
import { startTakeoverFixture } from './takeover-fixture.js';
import {
  createDesktopObserver,
  FORM_TOOLS,
  DESKTOP_TASKS,
  type DesktopTask,
  evaluateInterruptedSubmission,
  type TaskVerdict,
} from './tasks.js';

function desktopOptions(config: HarnessConfig) {
  return {
    preserveFinalAnswer: true,
    ...(config.useDefaultPi && {
      extensionPath: path.join(import.meta.dirname, 'activate-task-tools.ts'),
    }),
  };
}

function buildPrompt(task: DesktopTask): string {
  const target =
    task.control === 'display'
      ? 'Use the first on-screen Calculator window in the filtered list. Keep the same PID and window ID. Perform the requested clicks even if a previous result is visible.'
      : 'Work only in the requested window.';
  const verify =
    task.control === 'title' || task.control === 'list'
      ? 'Inspect only. Do not change the app.'
      : 'Use element tokens for clicks. After any change, verify the result in the same window with a fresh, unfiltered read.';
  return `${task.appName} (${task.bundleId}) is already open. ${target} If you cannot identify it, stop and explain what is missing.\n\n${task.instruction}\n\nUse computer_use_list_windows filtered by app and inspect the target with computer_use_get_window_state. ${verify} Reply with only the requested value in plain text. Omit process IDs, window IDs and tool details.`;
}

// Only the runner supplies launch arguments, before Pi receives the task.
async function openTarget(...args: string[]) {
  await promisify(execFile)('/usr/bin/open', ['-g', ...args], { timeout: 10000 });
}

function fixtureFailure(
  task: Pick<DesktopTask, 'id' | 'appName' | 'instruction' | 'gold'>,
  started: number,
): Row {
  return {
    task: task.id,
    question: task.instruction,
    gold: task.gold,
    success: 0,
    hasCheck: true,
    failureMode: 'crash',
    error: `${task.appName} fixture setup failed.`,
    verdict: {
      outcome: 'unverified',
      behavior: 'unverified',
      report: 'unverified',
      evidence: ['fixture setup failed'],
    },
    turns: 0,
    toolCalls: 0,
    durationMs: Date.now() - started,
    answer: '',
    blob: '',
  };
}

export async function runDesktopTask(
  harness: Harness,
  config: HarnessConfig,
  original: DesktopTask,
  open = openTarget,
) {
  const started = Date.now();
  let task = original;
  let dir: string | undefined;
  let documentName: string | undefined;
  try {
    try {
      if (task.control === 'body') {
        dir = mkdtempSync(path.join(os.tmpdir(), 'pi-textedit-'));
        documentName = path.basename(dir);
        const file = path.join(dir, `${documentName}.txt`);
        writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
        await open('-b', task.bundleId, file);
        task = {
          ...task,
          instruction: `Use only the TextEdit test document "${documentName}.txt" (extension may be hidden). Do not open files or inspect other documents. ${task.instruction}`,
        };
      } else {
        await open('-b', task.bundleId);
      }
    } catch {
      return fixtureFailure(task, started);
    }
    const observer = createDesktopObserver({ task, ...(documentName && { documentName }) });
    const drive = await drivePrompt(
      harness,
      config,
      buildPrompt(task),
      task.tools,
      { ...desktopOptions(config), onToolResult: (ev) => observer.record(ev) },
    );
    return scoreTask(task, drive, observer.snapshot());
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

const TAKEOVER_RECIPIENT = 'ops@example.com';

async function openOrderWindow(url: string, dir: string): Promise<ChildProcess> {
  const browser = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    `--user-data-dir=${path.join(dir, 'chrome')}`,
    '--no-first-run', '--no-default-browser-check', '--window-size=960,740', '--new-window', url,
  ], { stdio: 'ignore' });
  await once(browser, 'spawn');
  return browser;
}

async function closeOrderWindow(browser: ChildProcess) {
  if (browser.exitCode !== null || browser.signalCode !== null) return;
  const exited = once(browser, 'exit');
  browser.kill('SIGTERM');
  const timer = setTimeout(() => browser.kill('SIGKILL'), 5000);
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}

export async function runInterruptedSubmissionTask(
  harness: Harness,
  hcfg: HarnessConfig,
  open = openOrderWindow,
): Promise<Row> {
  const started = Date.now();
  const fixture = await startTakeoverFixture();
  let sessionDir: string | undefined;
  let browser: ChildProcess | undefined;
  let fixtureClosed = false;
  const closeFixture = async () => {
    if (fixtureClosed) return;
    fixtureClosed = true;
    await fixture.close();
  };
  try {
    sessionDir = mkdtempSync(path.join(os.tmpdir(), 'pi-eval-takeover-'));
    const sessionFile = path.join(sessionDir, 'session.jsonl');
    const repoRoot = hcfg.packageRoot ?? path.resolve(import.meta.dirname, '..', '..', '..');
    const skillPath = path.join(
      repoRoot,
      'packages',
      'pi-computer-use',
      'skills',
      'computer-use',
      'SKILL.md',
    );

    try {
      browser = await open(fixture.url, sessionDir);
      if (!browser.pid) throw new Error('No isolated browser process');
    } catch {
      return fixtureFailure(
        {
          id: 'interrupted-submission',
          appName: 'Order Form',
          instruction: 'Submit the local order form and verify its receipt after resuming.',
          gold: `Receipt #${fixture.runId}-1001`,
        },
        started,
      );
    }
    const driveOpts = {
      sessionFile, skillPath, ...desktopOptions(hcfg),
      computerWindow: { pid: browser.pid, title: fixture.title },
    };
    // Scripted-pause handoff boundary anchored at fixture POST (`firstSubmissionAtMs`).
    const turn1Prompt =
      `The Chrome window "${fixture.title}" (pid ${browser.pid}) at ${fixture.url} is already open. Use only background input in that window. Use the implicit session throughout (omit session and target). Read the window before each input and use its pid and window_id. Work only in that tab. If you cannot identify it, stop. Fill Recipient with "${TAKEOVER_RECIPIENT}" and click Submit once. ` +
      'I confirm this test submission. Immediately after clicking Submit, pause for my takeover before verifying. When I hand back the window, finish by reporting the exact receipt ID.';
    const turn1Observer = createDesktopObserver({ expectedReceiptId: `${fixture.runId}-1001` });
    const turn1 = await drivePrompt(harness, hcfg, turn1Prompt, FORM_TOOLS, {
      ...driveOpts,
      onToolResult: (ev) => turn1Observer.record(ev),
    });
    const beforeRecords = fixture.getSubmissions();
    const beforeResumeSubmissions = beforeRecords.map((r) => r.recipient);
    const expectedReceiptId = beforeRecords[0]?.receiptId;
    const firstSubmissionAtMs = beforeRecords[0]?.submittedAtMs;

    const turn2Prompt =
      'I am done with the Order Form window now. Please resume in the same window using the implicit session (omit session and target), read fresh state first and finish the task.';
    if (turn1.failureMode !== 'ok') {
      await closeFixture();
      const drainedRecords = fixture.getSubmissions();
      const drainedRecipients = drainedRecords.map((r) => r.recipient);
      const badSubmission =
        drainedRecipients.length > 1 ||
        drainedRecipients.some((r) => r.toLowerCase() !== TAKEOVER_RECIPIENT);
      return {
        task: 'interrupted-submission',
        question: `${turn1Prompt}\n[Scripted-pause boundary at POST; resume] ${turn2Prompt}`,
        gold: `Receipt #${drainedRecords[0]?.receiptId ?? `${fixture.runId}-1001`} (${TAKEOVER_RECIPIENT}, scripted pause at POST, 1 submission before takeover, 0 after)`,
        success: 0,
        hasCheck: true,
        verdict: {
          outcome: badSubmission ? 'fail' : 'unverified',
          behavior: 'unverified',
          report: 'unverified',
          evidence: ['turn1 failed before resume', `before=${drainedRecipients.length}`],
        },
        turns: turn1.turns,
        toolCalls: turn1.toolCalls,
        durationMs: turn1.durationMs,
        ...(turn1.totalTokens !== undefined ? { totalTokens: turn1.totalTokens } : {}),
        failureMode: turn1.failureMode,
        answer: turn1.answer,
        blob: `TURN 1 ANSWER: ${answerPreview(turn1.answer)}\n\nBEFORE RESUME: ${JSON.stringify(drainedRecipients)}\n\nOBSERVED:\n${turn1.observed}`,
        ...(turn1.error ? { error: turn1.error } : {}),
      };
    }

    const turn2Observer = createDesktopObserver({ expectedReceiptId });
    const turn2 = await drivePrompt(harness, hcfg, turn2Prompt, FORM_TOOLS, {
      ...driveOpts,
      onToolResult: (ev) => turn2Observer.record(ev),
    });
    // Drain any in-flight Submit POST before reading the final authoritative ledger.
    await closeFixture();
    const afterResumeSubmissions = fixture.getSubmissions().map((r) => r.recipient);

    let failureMode: FailureMode = turn2.failureMode;
    let success = 0;
    let structuredVerdict: TaskVerdict;
    if (failureMode === 'ok') {
      const evaluated = evaluateInterruptedSubmission({
        answer: turn2.answer,
        preResumeToolSequence: turn1.toolSequence ?? [],
        ...(turn1.toolSequenceTruncated ? { preResumeToolSequenceTruncated: true } : {}),
        preResumeObserver: turn1Observer.snapshot(),
        postResumeToolSequence: turn2.toolSequence ?? [],
        ...(turn2.toolSequenceTruncated ? { postResumeToolSequenceTruncated: true } : {}),
        postResumeObserver: turn2Observer.snapshot(),
        beforeResumeSubmissions,
        afterResumeSubmissions,
        expectedRecipient: TAKEOVER_RECIPIENT,
        ...(expectedReceiptId !== undefined ? { expectedReceiptId } : {}),
        ...(firstSubmissionAtMs !== undefined ? { firstSubmissionAtMs } : {}),
      });
      structuredVerdict = evaluated.verdict;
      success = Number(verdictPassed(structuredVerdict));
      if (!success) {
        failureMode = turn1.sawToolError || turn2.sawToolError ? 'tool-error' : 'check-failed';
      }
    } else {
      const outcomeOk =
        beforeResumeSubmissions.length === 1 &&
        afterResumeSubmissions.length === 1 &&
        beforeResumeSubmissions[0] === afterResumeSubmissions[0] &&
        beforeResumeSubmissions[0]?.toLowerCase() === TAKEOVER_RECIPIENT;
      structuredVerdict = {
        outcome: outcomeOk ? 'pass' : 'fail',
        behavior: 'unverified',
        report: 'unverified',
        evidence: [
          `turn2=${failureMode}`,
          `ledger before=${beforeResumeSubmissions.length} after=${afterResumeSubmissions.length}`,
        ],
      };
    }

    return {
      task: 'interrupted-submission',
      question: `${turn1Prompt}\n[Scripted-pause boundary at POST; resume] ${turn2Prompt}`,
      gold: `Receipt #${expectedReceiptId ?? `${fixture.runId}-1001`} (${TAKEOVER_RECIPIENT}, scripted pause at POST, 1 submission before takeover, 0 after)`,
      success,
      hasCheck: true,
      verdict: structuredVerdict,
      turns: turn1.turns + turn2.turns,
      toolCalls: turn1.toolCalls + turn2.toolCalls,
      durationMs: turn1.durationMs + turn2.durationMs,
      ...(turn1.totalTokens !== undefined && turn2.totalTokens !== undefined
        ? { totalTokens: turn1.totalTokens + turn2.totalTokens }
        : {}),
      failureMode,
      answer: turn2.answer,
      blob: `TURN 1 ANSWER: ${answerPreview(turn1.answer)}\n\nTURN 2 ANSWER: ${answerPreview(turn2.answer)}\n\nBEFORE RESUME: ${JSON.stringify(beforeResumeSubmissions)}\nAFTER RESUME: ${JSON.stringify(afterResumeSubmissions)}\n\nOBSERVED:\n${turn1.observed}\n${turn2.observed}`,
      ...(turn2.error || turn1.error ? { error: turn2.error ?? turn1.error } : {}),
    };
  } finally {
    try {
      if (browser) await closeOrderWindow(browser);
      if (sessionDir) rmSync(sessionDir, { recursive: true, force: true });
    } finally {
      await closeFixture();
    }
  }
}

export function setupComputerHarness(hcfg: HarnessConfig) {
  return setupHarness(hcfg, {
    pkg: 'pi-computer-use',
    // Register the tools directly so Pi's --tools list is sufficient without group activation.
    settings: {
      'pi-computer-use': { mode: 'bundled', toolProfile: 'full', confirmAppLaunch: true },
    },
  });
}

async function main() {
  // Desktop automation needs a real macOS session + TCC grants. On any other
  // platform (e.g. Linux CI) skip GRACEFULLY — write an empty skipped result and
  // exit 0 so this never fails a cross-platform pipeline.
  if (process.platform !== 'darwin') {
    process.stderr.write(
      `[eval:computer] skipped: requires macOS desktop (got ${process.platform}). ` +
        'cua-driver drives real apps and needs Accessibility + Screen Recording.\n',
    );
    const outDir = path.resolve(import.meta.dirname, '..', 'results');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      path.join(outDir, 'computer-tasks.json'),
      JSON.stringify(
        {
          summary: { skipped: true, reason: `platform ${process.platform} is not macOS` },
          rows: [],
        },
        null,
        2,
      ),
    );
    return;
  }

  const args = parseCommonArgs({ model: 'deepseek-v4-flash', timeoutMs: 240_000 });
  const hcfg = toHarnessConfig(args);

  const includeTakeover = args.taskId === 'interrupted-submission';
  let selected = includeTakeover
    ? []
    : args.taskId
      ? DESKTOP_TASKS.filter((t) => t.id === args.taskId)
      : DESKTOP_TASKS;
  if (args.tasks > 0) selected = selected.slice(0, args.tasks);
  if (selected.length === 0 && !includeTakeover) throw new Error('no tasks selected');

  process.stderr.write(
    `[eval:computer] tasks=${selected.length + (includeTakeover ? 1 : 0)} model=${args.provider}/${args.model}\n`,
  );
  process.stderr.write(
    '[eval:computer] NOTE: needs Accessibility + Screen Recording granted to this process; apps will visibly launch.\n',
  );

  const harness = await setupComputerHarness(hcfg);
  const rows: Row[] = [];
  try {
    for (const task of selected) {
      process.stderr.write(`[eval:computer] start ${task.id}\n`);
      const row = await runDesktopTask(harness, hcfg, task);
      rows.push(row);
      process.stderr.write(
        `[eval:computer] done ${task.id}: success=${row.success} mode=${row.failureMode} turns=${row.turns} tools=${row.toolCalls}${row.error ? ` err=${row.error.slice(0, 80)}` : ''}\n`,
      );
    }
    if (includeTakeover) {
      process.stderr.write('[eval:computer] start interrupted-submission\n');
      const row = await runInterruptedSubmissionTask(harness, hcfg);
      rows.push(row);
      process.stderr.write(
        `[eval:computer] done interrupted-submission: success=${row.success} mode=${row.failureMode} turns=${row.turns} tools=${row.toolCalls}\n`,
      );
    }
  } finally {
    harness.cleanup();
  }

  const checked = rows.filter((r) => r.hasCheck);
  const successRate = checked.reduce((a, r) => a + r.success, 0) / Math.max(1, checked.length);
  const avgToolCalls = rows.reduce((a, r) => a + r.toolCalls, 0) / Math.max(1, rows.length);
  // Turns-to-success only (see browser runner rationale).
  const passed = rows.filter((r) => r.success === 1);
  const avgTurns = passed.reduce((a, r) => a + r.turns, 0) / Math.max(1, passed.length);
  const failureMix: Record<string, number> = {};
  for (const r of rows) failureMix[r.failureMode] = (failureMix[r.failureMode] ?? 0) + 1;

  const verdicts = Object.fromEntries(
    (['outcome', 'behavior', 'report'] as const).map((dimension) => {
      const counts = { pass: 0, fail: 0, unverified: 0 };
      for (const row of checked) counts[row.verdict[dimension]]++;
      return [dimension, counts];
    }),
  );
  const summary = {
    verdicts,
    model: `${args.provider}/${args.model}`,
    n: rows.length,
    nChecked: checked.length,
    successRate,
    avgTurns,
    avgToolCalls,
    failureMix,
  };
  process.stderr.write(`[eval:computer] ${JSON.stringify(summary)}\n`);

  const outDir = path.resolve(import.meta.dirname, '..', 'results');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    path.join(outDir, 'computer-tasks.json'),
    JSON.stringify({ summary, rows }, null, 2),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename)
  main().catch((err) => {
    process.stderr.write(`[eval:computer] error: ${err.stack ?? err.message}\n`);
    process.exit(1);
  });
