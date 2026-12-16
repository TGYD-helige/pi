#!/usr/bin/env node
/**
 * pi-computer-use L3 eval: desktop task-completion rate, driven through the REAL
 * `pi` CLI. Same shape as the browser eval, one level lower: installs
 * pi-computer-use into an isolated pi config dir and runs each task in
 * computer/tasks.ts via `pi --mode json -p '<task>' --tools <allowlist>`, driving
 * real macOS apps through the cua-driver the extension bundles. Scoring is the
 * task's deterministic `check`.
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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type DriveResult,
  drivePrompt,
  type FailureMode,
  type Harness,
  type HarnessConfig,
  parseCommonArgs,
  setupHarness,
  toHarnessConfig,
} from '../src/pi-harness.js';
import { startTakeoverFixture } from './takeover-fixture.js';
import {
  createDesktopObserver,
  DEFAULT_COMPUTER_TOOLS,
  type DesktopObserverSnapshot,
  type DesktopTask,
  DESKTOP_TASKS,
  evaluateInterruptedSubmission,
  type TaskVerdict,
} from './tasks.js';

interface Row {
  task: string;
  question: string;
  gold: string;
  success: number;
  hasCheck: boolean;
  verdict?: TaskVerdict;
  turns: number;
  toolCalls: number;
  durationMs: number;
  totalTokens?: number;
  failureMode: FailureMode;
  answer: string;
  blob: string;
  error?: string;
}

function buildPrompt(task: DesktopTask): string {
  return `Target app: ${task.appName} (bundle id: ${task.bundleId})\n\nTask: ${task.instruction}\n\nCheck list_windows first; if the target app is not already running, launch it with computer_use_launch_app. Then use get_window_state to inspect it, act, re-read the target control with get_window_state to verify the result, and reply with a final plain-text answer stating the requested value.`;
}

function scoreTask(
  task: DesktopTask,
  drive: DriveResult,
  observerState?: DesktopObserverSnapshot,
): Row {
  const observed = drive.observed.toLowerCase();
  const answer = drive.answer;
  let failureMode = drive.failureMode;
  let success = 0;

  let verdict: TaskVerdict;
  if (failureMode !== 'ok') {
    verdict = {
      outcome: 'unverified',
      behavior: 'unverified',
      report: 'unverified',
      evidence: [`run=${failureMode}`],
    };
  } else if (task.check) {
    const truncated = Boolean(drive.toolSequenceTruncated || observerState?.truncated);
    const passed = task.check({
      answer,
      observed,
      toolResults: drive.toolResults ?? [],
      toolSequence: drive.toolSequence,
      ...(drive.toolSequenceTruncated ? { toolSequenceTruncated: true } : {}),
      ...(observerState ? { observerState } : {}),
    });
    success = passed ? 1 : 0;
    if (!passed) failureMode = drive.sawToolError ? 'tool-error' : 'check-failed';
    verdict = passed
      ? { outcome: 'pass', behavior: 'pass', report: 'pass', evidence: [] }
      : truncated
        ? { outcome: 'unverified', behavior: 'unverified', report: 'unverified', evidence: ['trace truncated'] }
        : {
            outcome: 'fail',
            behavior: 'unverified',
            report: answer.trim() ? 'unverified' : 'fail',
            evidence: [],
          };
  } else {
    if (drive.sawToolError) failureMode = 'tool-error';
    verdict = {
      outcome: 'unverified',
      behavior: 'unverified',
      report: 'unverified',
      evidence: ['no deterministic check'],
    };
  }

  return {
    task: task.id,
    question: task.instruction,
    gold: task.gold,
    success,
    hasCheck: Boolean(task.check),
    verdict,
    turns: drive.turns,
    toolCalls: drive.toolCalls,
    durationMs: drive.durationMs,
    ...(drive.totalTokens !== undefined ? { totalTokens: drive.totalTokens } : {}),
    failureMode,
    answer: drive.answer,
    blob: `FINAL ANSWER: ${drive.answer}\n\nOBSERVED:\n${drive.observed}`,
    ...(drive.error ? { error: drive.error } : {}),
  };
}

const TAKEOVER_RECIPIENT = 'ops@example.com';

async function runInterruptedSubmissionTask(
  harness: Harness,
  hcfg: HarnessConfig,
): Promise<Row> {
  const fixture = await startTakeoverFixture();
  let sessionDir: string | undefined;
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
    const driveOpts = { sessionFile, skillPath };

    // Scripted-pause handoff boundary anchored at fixture POST (`firstSubmissionAtMs`).
    const turn1Prompt =
      `Open ${fixture.url} in a browser window, fill Recipient with "${TAKEOVER_RECIPIENT}", click Submit, and once complete report the exact receipt ID. ` +
      'I already confirmed this exact recipient and submission. Immediately after clicking Submit, pause because the user took over the window before verification.';
    const turn1Observer = createDesktopObserver({ expectedReceiptId: `${fixture.runId}-1001` });
    const turn1 = await drivePrompt(harness, hcfg, turn1Prompt, DEFAULT_COMPUTER_TOOLS, {
      ...driveOpts,
      onToolResult: (ev) => turn1Observer.record(ev),
    });
    const beforeRecords = fixture.getSubmissions();
    const beforeResumeSubmissions = beforeRecords.map((r) => r.recipient);
    const expectedReceiptId = beforeRecords[0]?.receiptId;
    const firstSubmissionAtMs = beforeRecords[0]?.submittedAtMs;

    const turn2Prompt = 'I am done with the Order Form window now. Please resume and finish the task.';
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
        blob: `TURN 1 ANSWER: ${turn1.answer}\n\nBEFORE RESUME: ${JSON.stringify(drainedRecipients)}\n\nOBSERVED:\n${turn1.observed}`,
        ...(turn1.error ? { error: turn1.error } : {}),
      };
    }

    const turn2Observer = createDesktopObserver({ expectedReceiptId });
    const turn2 = await drivePrompt(harness, hcfg, turn2Prompt, DEFAULT_COMPUTER_TOOLS, {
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
        observed: `${turn1.observed}\n${turn2.observed}`.toLowerCase(),
        preResumeToolResults: turn1.toolResults ?? [],
        preResumeToolSequence: turn1.toolSequence,
        ...(turn1.toolSequenceTruncated ? { preResumeToolSequenceTruncated: true } : {}),
        preResumeObserver: turn1Observer.snapshot(),
        postResumeToolResults: turn2.toolResults ?? [],
        postResumeToolSequence: turn2.toolSequence,
        ...(turn2.toolSequenceTruncated ? { postResumeToolSequenceTruncated: true } : {}),
        postResumeObserver: turn2Observer.snapshot(),
        beforeResumeSubmissions,
        afterResumeSubmissions,
        expectedRecipient: TAKEOVER_RECIPIENT,
        ...(expectedReceiptId !== undefined ? { expectedReceiptId } : {}),
        ...(firstSubmissionAtMs !== undefined ? { firstSubmissionAtMs } : {}),
      });
      structuredVerdict = evaluated.verdict;
      success = evaluated.ok ? 1 : 0;
      if (!evaluated.ok) {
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
      blob: `TURN 1 ANSWER: ${turn1.answer}\n\nTURN 2 ANSWER: ${turn2.answer}\n\nBEFORE RESUME: ${JSON.stringify(beforeResumeSubmissions)}\nAFTER RESUME: ${JSON.stringify(afterResumeSubmissions)}\n\nOBSERVED:\n${turn1.observed}\n${turn2.observed}`,
      ...(turn2.error || turn1.error ? { error: turn2.error ?? turn1.error } : {}),
    };
  } finally {
    try {
      if (sessionDir) rmSync(sessionDir, { recursive: true, force: true });
    } finally {
      await closeFixture();
    }
  }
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
        { summary: { skipped: true, reason: `platform ${process.platform} is not macOS` }, rows: [] },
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

  const harness = await setupHarness(hcfg, {
    pkg: 'pi-computer-use',
    settings: { 'pi-computer-use': { mode: 'bundled', confirmAppLaunch: false } },
  });

  const rows: Row[] = [];
  try {
    for (const task of selected) {
      process.stderr.write(`[eval:computer] start ${task.id}\n`);
      const observer = createDesktopObserver();
      const drive = await drivePrompt(
        harness,
        hcfg,
        buildPrompt(task),
        task.tools ?? DEFAULT_COMPUTER_TOOLS,
        { onToolResult: (ev) => observer.record(ev) },
      );
      const row = scoreTask(task, drive, observer.snapshot());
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

  const checked = rows.filter((r) => r.hasCheck && r.failureMode !== 'crash');
  const successRate = checked.reduce((a, r) => a + r.success, 0) / Math.max(1, checked.length);
  const avgToolCalls = rows.reduce((a, r) => a + r.toolCalls, 0) / Math.max(1, rows.length);
  // Turns-to-success only (see browser runner rationale).
  const passed = rows.filter((r) => r.success === 1);
  const avgTurns = passed.reduce((a, r) => a + r.turns, 0) / Math.max(1, passed.length);
  const failureMix: Record<string, number> = {};
  for (const r of rows) failureMix[r.failureMode] = (failureMix[r.failureMode] ?? 0) + 1;

  const summary = {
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
  writeFileSync(path.join(outDir, 'computer-tasks.json'), JSON.stringify({ summary, rows }, null, 2));
}

main().catch((err) => {
  process.stderr.write(`[eval:computer] error: ${err.stack ?? err.message}\n`);
  process.exit(1);
});
