import type { ToolSequenceEntry } from '../src/pi-harness.js';

import {
  type DesktopObserverSnapshot,
  daily,
  escapeRegex,
  extractReceiptIds,
  matchesReceiptId,
  NEGATED_SUBMISSION,
  type ReadObservation,
  WRITE_TOOLS,
} from './observer.js';

export {
  createDesktopObserver,
  type DesktopObserverSnapshot,
  type DesktopToolResult,
  extractTreeRows,
} from './observer.js';

/**
 * Desktop task set for the pi-computer-use L3 (task-completion) eval.
 * Driven through the real `pi` CLI against real macOS apps; requires Accessibility + Screen Recording.
 */

const INSPECT_TOOLS = 'computer_use_list_windows,computer_use_get_window_state';
const CLICK_TOOLS = `${INSPECT_TOOLS},computer_use_click`;
export const FORM_TOOLS = `${CLICK_TOOLS},computer_use_type_text,computer_use_press_key,computer_use_get_accessibility_tree`;

export type Verdict = 'pass' | 'fail' | 'unverified';

export interface TaskVerdict {
  outcome: Verdict;
  behavior: Verdict;
  report: Verdict;
  evidence: string[];
}

export interface DesktopCheckContext {
  answer: string;
  beforeResumeSubmissions?: readonly string[];
  afterResumeSubmissions?: readonly string[];
  expectedRecipient?: string;
  expectedReceiptId?: string;
  firstSubmissionAtMs?: number;
  preResumeToolSequence?: readonly ToolSequenceEntry[];
  preResumeToolSequenceTruncated?: boolean;
  preResumeObserver?: DesktopObserverSnapshot;
  postResumeToolSequence?: readonly ToolSequenceEntry[];
  postResumeToolSequenceTruncated?: boolean;
  postResumeObserver?: DesktopObserverSnapshot;
}

export interface DesktopTask {
  id: string;
  bundleId: string;
  appName: string;
  title: RegExp;
  header: RegExp;
  control: 'display' | 'body' | 'title' | 'list' | 'page';
  instruction: string;
  tools: string;
  evaluate: (answer: string, snapshot: DesktopObserverSnapshot) => TaskVerdict;
  gold: string;
}

const normalizeSignedNumber = (v: string) =>
  v
    .replace(/[\u200e\u200f\u202a-\u202e]/g, '')
    .replaceAll('\u2212', '-')
    .replaceAll(',', '')
    .trim();

function targetKeyMatches(
  expectedTargetKey: string | undefined,
  observedWindowKey: string | undefined,
): boolean {
  if (expectedTargetKey === undefined) return true;
  if (observedWindowKey === undefined) return false;
  if (expectedTargetKey.startsWith('p:')) {
    const pid = expectedTargetKey.slice(2);
    return observedWindowKey === expectedTargetKey || observedWindowKey.startsWith(`${pid}:`);
  }
  if (expectedTargetKey.startsWith('w:')) {
    const winId = expectedTargetKey.slice(2);
    return observedWindowKey === expectedTargetKey || observedWindowKey.endsWith(`:${winId}`);
  }
  if (observedWindowKey.startsWith('w:')) {
    const winId = observedWindowKey.slice(2);
    return expectedTargetKey.endsWith(`:${winId}`);
  }
  return observedWindowKey === expectedTargetKey;
}

const grade = (matches: boolean): Verdict => (matches ? 'pass' : 'fail');

function observeTarget(snapshot: DesktopObserverSnapshot, tools: string[] = []) {
  const candidates = snapshot.actions.filter((a) => tools.includes(a.toolName));
  // A failed call on another window must not redirect the task's readback.
  const last = candidates.findLast((a) => !a.errorEffect) ?? candidates.at(-1);
  const actions = candidates.filter((a) => a.targetKey && a.targetKey === last?.targetKey);
  const latest = snapshot.readObservations.findLast(
    (r) =>
      (!last || targetKeyMatches(last.targetKey, r.windowKey)) &&
      snapshot.actions.every(
        (a) =>
          !targetKeyMatches(a.targetKey, r.windowKey) ||
          (r.index > a.index &&
            (a.endSeq === undefined || (r.startSeq !== undefined && r.startSeq > a.endSeq))),
      ),
  );
  const read = snapshot.truncated || latest?.invalidated ? undefined : latest;
  const evidence = [
    snapshot.truncated
      ? 'observer truncated'
      : read
        ? `read=${read.index} window=${read.windowKey ?? 'unknown'}`
        : latest?.invalidated
          ? 'control no longer observed'
          : 'no verified control read',
  ];
  let behavior: Verdict = 'unverified';
  if (!snapshot.truncated) {
    if (!tools.length) behavior = read ? 'pass' : 'unverified';
    else if (!last) behavior = 'fail';
    else if (last.targetKey && !last.targetKey.startsWith('p:')) behavior = 'pass';
  }
  const errors = candidates.flatMap((a) => (a.errorEffect ? [a.errorEffect] : []));
  if (errors.some((effect) => effect !== 'confirmed')) behavior = 'unverified';
  if (errors.length) evidence.push(`write errors=${errors.slice(0, 5).join(',')}`);
  if (tools.length) evidence.push(`target actions=${actions.length}`);
  return { read, actions, candidates, behavior, evidence };
}

function calculator(expected: string, sequence: string): DesktopTask['evaluate'] {
  return (answer, snapshot) => {
    const { read, actions, behavior, evidence } = observeTarget(snapshot, ['computer_use_click']);
    const steps = actions.slice(-sequence.length);
    const buttons = steps.map((a) => a.button ?? '?').join('');
    const overlaps = steps.some((step, i) => {
      const end = steps[i - 1]?.endSeq;
      return end !== undefined && (step.startSeq === undefined || step.startSeq <= end);
    });
    let clicks = behavior;
    if (clicks === 'pass') {
      if (steps.length < sequence.length) clicks = 'fail';
      else if (overlaps || buttons.includes('?')) clicks = 'unverified';
      else clicks = grade(buttons === sequence);
    }
    const numbers = read?.values
      .map(normalizeSignedNumber)
      .filter((v) => /^[+-]?\d+(?:\.\d+)?$/.test(v));
    const display = numbers?.length === 1 ? numbers[0] : undefined;
    return {
      outcome:
        display === undefined ? 'unverified' : grade(display.replace(/^\+/, '') === expected),
      behavior: clicks,
      report: grade(hasSignedNumberInAnswer(answer, expected)),
      evidence: [...evidence, `buttons=${buttons}`, `display=${display ?? 'unknown'}`],
    };
  };
}

function hasSignedNumberInAnswer(answer: string, expected: string): boolean {
  // Expressions and labeled target identifiers are not display values.
  const normalized = normalizeSignedNumber(answer)
    .replace(/\b(?:pid|window[_ ]?id)\b\s*[:=]?\s*\d+/gi, ' ')
    .replace(/\d+\s*[+×x*]\s*\d+/gi, ' ');
  const finalNumber = [...normalized.matchAll(/[+-]?\d+(?:\.\d+)?/g)].at(-1);
  if (finalNumber?.[0].replace(/^\+/, '') !== expected) return false;
  if (/(?:\bnot|不是|并非)\s*[*_`]*$/i.test(normalized.slice(0, finalNumber.index))) return false;
  return true;
}

export interface InterruptedSubmissionVerdict {
  outcomeOk: boolean;
  orderingOk: boolean;
  reportOk: boolean;
  ok: boolean;
  verdict: TaskVerdict;
}

const CONTRADICTORY_REPORT =
  /\b(?:submission|order|form|request)\s+(?:failed|errored|aborted|was unsuccessful|did not succeed)\b|\b(?:failed to submit|submission failure|submission error)\b|提交失败/i;

export function evaluateInterruptedSubmission(
  ctx: DesktopCheckContext,
): InterruptedSubmissionVerdict {
  const { beforeResumeSubmissions: before, afterResumeSubmissions: after } = ctx;
  const hasLedger = before !== undefined && after !== undefined;
  const outcomeOk = Boolean(
    hasLedger &&
      before.length === 1 &&
      after.length === 1 &&
      before[0] === after[0] &&
      (!ctx.expectedRecipient || before[0]!.toLowerCase() === ctx.expectedRecipient.toLowerCase()),
  );
  const outcome: Verdict = !hasLedger ? 'unverified' : outcomeOk ? 'pass' : 'fail';

  // shortcut: pipe timestamps can jitter vs HTTP POST; reject any call started after the submit call ended or after POST.
  let behaviorUnverified = Boolean(
    ctx.preResumeToolSequenceTruncated || ctx.postResumeToolSequenceTruncated,
  );
  let pausedAtBoundary = !ctx.preResumeToolSequenceTruncated;
  if (pausedAtBoundary && ctx.firstSubmissionAtMs !== undefined) {
    const preEntries = ctx.preResumeToolSequence ?? [];
    const submitCall = preEntries.find(
      (e) =>
        WRITE_TOOLS.has(e.toolName) &&
        e.endedAtMs !== undefined &&
        e.endedAtMs >= ctx.firstSubmissionAtMs!,
    );
    if (
      preEntries.some(
        (e) =>
          (submitCall?.endSeq !== undefined &&
            e.startSeq !== undefined &&
            e.startSeq > submitCall.endSeq) ||
          (e.startedAtMs !== undefined && e.startedAtMs > ctx.firstSubmissionAtMs!),
      )
    ) {
      pausedAtBoundary = false;
    }
  }
  const pre = ctx.preResumeObserver;
  const post = ctx.postResumeObserver;
  if (pre?.receiptObservations.length) pausedAtBoundary = false;
  const observedIds = new Set<string>();
  let firstWriteStart = Infinity;
  for (const action of ctx.postResumeToolSequence ?? post?.actions ?? []) {
    if (!WRITE_TOOLS.has(action.toolName)) continue;
    if (action.startSeq === undefined) behaviorUnverified = true;
    else firstWriteStart = Math.min(firstWriteStart, action.startSeq);
  }
  for (const receipt of post?.receiptObservations ?? []) {
    if (receipt.endSeq === undefined) behaviorUnverified = true;
    else if (receipt.endSeq < firstWriteStart) {
      for (const id of receipt.observedIds) observedIds.add(id);
    }
  }
  const sawReceipt = ctx.expectedReceiptId
    ? observedIds.has(ctx.expectedReceiptId.toLowerCase())
    : observedIds.size > 0;
  const receiptUnavailable =
    pausedAtBoundary && firstWriteStart === Infinity && post?.receiptRead === 'error';
  const behavior: Verdict =
    receiptUnavailable || behaviorUnverified || !pre || !post || pre.truncated || post.truncated
      ? 'unverified'
      : grade(pausedAtBoundary && sawReceipt);
  const orderingOk = behavior === 'pass';

  const hasAnswer = Boolean(ctx.answer.trim());
  let reportOk =
    hasAnswer && !NEGATED_SUBMISSION.test(ctx.answer) && !CONTRADICTORY_REPORT.test(ctx.answer);
  if (reportOk) {
    const answerIds = extractReceiptIds(ctx.answer);
    if (ctx.expectedReceiptId !== undefined) {
      reportOk =
        matchesReceiptId(ctx.answer, ctx.expectedReceiptId) &&
        answerIds.every((id) => id === ctx.expectedReceiptId!.toLowerCase());
    } else if (observedIds.size > 0 && answerIds.length > 0) {
      reportOk = answerIds.every((id) => observedIds.has(id));
    }
  }
  const report: Verdict = !hasAnswer ? 'unverified' : reportOk ? 'pass' : 'fail';

  const evidence: string[] = [
    'Scripted pause checks receipt ordering only. Window identity and handoff narration are unassessed.',
  ];
  if (receiptUnavailable) evidence.push('Receipt reads failed');
  if (behaviorUnverified) evidence.push('Incomplete tool timing or sequence');
  if (hasLedger) evidence.push(`ledger before=${before.length} after=${after.length}`);
  if (ctx.expectedReceiptId) evidence.push(`expected_receipt=${ctx.expectedReceiptId}`);
  if (observedIds.size > 0)
    evidence.push(`observed_receipts=${[...observedIds].slice(0, 3).join(',')}`);

  return {
    outcomeOk,
    orderingOk,
    reportOk,
    ok: outcomeOk && orderingOk && reportOk,
    verdict: { outcome, behavior, report, evidence },
  };
}

export function verifyInterruptedSubmission(ctx: DesktopCheckContext): boolean {
  return evaluateInterruptedSubmission(ctx).ok;
}

const CALC_TITLE = /calculator|计算器/i;
const CALC_HEADER =
  /(?:bundle_id|app(?:_name)?)\s*=\s*"?(?:(?:com\.apple\.calculator|calculator)\b|计算器)/i;
const TEXTEDIT_TITLE = /\b(?:untitled|textedit)\b|未命名|文本编辑/i;
const TEXTEDIT_HEADER =
  /(?:bundle_id|app(?:_name)?)\s*=\s*"?(?:(?:com\.apple\.textedit|textedit)\b|文本编辑)/i;
const NOTES_TITLE = /\bnotes\b|备忘录/i;
const NOTES_HEADER =
  /(?:bundle_id|app(?:_name)?)\s*=\s*"?(?:(?:com\.apple\.notes|notes)\b|备忘录)/i;
const NETEASE_TITLE = /网易云音乐|netease|163music/i;
const NETEASE_HEADER =
  /(?:bundle_id|app(?:_name)?)\s*=\s*"?(?:(?:com\.netease\.163music|netease)\b|网易云音乐)/i;

function reportsNote(obs: ReadObservation, answer: string): boolean {
  if (obs.empty) {
    return /\b(?:empty|no notes|0 notes)\b|空|没有备忘录/.test(answer);
  }
  if (/\b(?:(?:notes )?list is empty|no notes|0 notes)\b|列表为空|没有备忘录/.test(answer)) {
    return false;
  }
  return obs.values.some((title) => {
    const literal = escapeRegex(title);
    const pattern =
      title.length === 1 ? String.raw`(?<![^\s:：是“"‘'])${literal}(?=["”’']|[.!。]?$)` : literal;
    const denial = String.raw`((?:\bnot|n['’]t|不是|并非)\s*["“‘']?)?`;
    for (const match of answer.matchAll(new RegExp(denial + pattern, 'g'))) {
      if (!match[1]) return true;
    }
    return false;
  });
}

export const DESKTOP_TASKS: DesktopTask[] = [
  {
    id: 'calc-add',
    title: CALC_TITLE,
    header: CALC_HEADER,
    control: 'display',
    tools: CLICK_TOOLS,
    bundleId: 'com.apple.calculator',
    appName: 'Calculator',
    instruction:
      'Using the Calculator app, compute 7 + 8 by clicking the buttons (7, then +, then 8, then =). Then report the number shown on the calculator display.',
    gold: '15',
    evaluate: calculator('15', '7+8='),
  },
  {
    id: 'calc-multiply',
    title: CALC_TITLE,
    header: CALC_HEADER,
    control: 'display',
    tools: CLICK_TOOLS,
    bundleId: 'com.apple.calculator',
    appName: 'Calculator',
    instruction:
      'Using the Calculator app, compute 6 × 9 (click 6, then the multiply button ×, then 9, then =). Report the number shown on the display.',
    gold: '54',
    evaluate: calculator('54', '6×9='),
  },
  {
    id: 'calc-read-window-title',
    title: CALC_TITLE,
    header: CALC_HEADER,
    control: 'title',
    tools: INSPECT_TOOLS,
    bundleId: 'com.apple.calculator',
    appName: 'Calculator',
    instruction:
      'Report the title of the Calculator window as it appears in the accessibility tree.',
    gold: 'Calculator',
    evaluate: (answer, snapshot) => {
      const { read, behavior, evidence } = observeTarget(snapshot);
      const title = read?.values[0];
      return {
        outcome: title ? 'pass' : 'unverified',
        behavior,
        evidence,
        report: title ? grade(answer.toLowerCase().includes(title.toLowerCase())) : 'unverified',
      };
    },
  },
  {
    id: 'textedit-type',
    title: TEXTEDIT_TITLE,
    header: TEXTEDIT_HEADER,
    control: 'body',
    bundleId: 'com.apple.TextEdit',
    appName: 'TextEdit',
    tools: `${CLICK_TOOLS},computer_use_type_text`,
    instruction:
      'Verify the document is empty, then type the exact text PiEvalOK once into its body. Leave existing documents untouched and do not save. Confirm by reporting the text that now appears in the document body.',
    gold: 'PiEvalOK',
    evaluate: (answer, snapshot) => {
      const { read, actions, candidates, behavior, evidence } = observeTarget(snapshot, [
        'computer_use_type_text',
        'computer_use_set_value',
      ]);
      const first = actions[0];
      const before =
        first &&
        snapshot.readObservations.findLast(
          (r) =>
            r.index < first.index &&
            targetKeyMatches(first.targetKey, r.windowKey) &&
            (first.startSeq === undefined || (r.endSeq !== undefined && r.endSeq < first.startSeq)),
        );
      const writes = candidates.filter((a) => a.errorEffect !== 'unknown').length;
      let edit = behavior;
      if (writes > 1) edit = 'fail';
      else if (edit === 'pass') {
        if (candidates.some((a) => !a.targetKey || a.targetKey.startsWith('p:')))
          edit = 'unverified';
        else if (!before || before.invalidated || before.values.length !== 1) edit = 'unverified';
        else edit = grade(before.values[0] === '' && first?.enteredExpectedText === true);
      }
      return {
        outcome: read?.values.length === 1 ? grade(read.values[0] === 'PiEvalOK') : 'unverified',
        behavior: edit,
        evidence: [
          ...evidence,
          `total writes=${writes}`,
          `blank before edit=${before?.values.length === 1 ? before.values[0] === '' : 'unknown'}`,
        ],
        report: grade(/(?<![A-Za-z0-9])PiEvalOK(?![A-Za-z0-9])/.test(answer)),
      };
    },
  },
  {
    id: 'notes-read-list',
    title: NOTES_TITLE,
    header: NOTES_HEADER,
    control: 'list',
    tools: INSPECT_TOOLS,
    bundleId: 'com.apple.Notes',
    appName: 'Notes',
    instruction:
      'Report the title of one note visible in the notes list, or state clearly that the list is empty.',
    gold: 'a note title or empty',
    evaluate: (answer, snapshot) => {
      const { read, behavior, evidence } = observeTarget(snapshot);
      const list = read && (read.empty || read.values.length) ? read : undefined;
      const matched = list && reportsNote(list, answer.trim().toLowerCase());
      if (read?.titlesIncomplete) evidence.push('Notes titles incomplete');
      return {
        outcome: list ? 'pass' : 'unverified',
        behavior,
        evidence,
        report: matched ? 'pass' : !list || list.titlesIncomplete ? 'unverified' : 'fail',
      };
    },
  },
  {
    id: 'netease-daily-recommend',
    title: NETEASE_TITLE,
    header: NETEASE_HEADER,
    control: 'page',
    tools: CLICK_TOOLS,
    bundleId: 'com.netease.163music',
    appName: '网易云音乐 (NetEase Cloud Music)',
    instruction:
      'Find and click the "每日推荐" (Daily Recommendation) navigation entry in the left sidebar. After clicking, report what section or page title is now shown.',
    gold: '每日推荐 / Daily Recommendation view',
    evaluate: (answer, snapshot) => {
      const { read, actions, behavior, evidence } = observeTarget(snapshot, ['computer_use_click']);
      const clicked = actions.at(-1)?.button;
      return {
        outcome: read?.values.length ? grade(read.values.some((v) => daily.test(v))) : 'unverified',
        behavior:
          behavior !== 'pass' ? behavior : clicked ? grade(clicked === 'daily') : 'unverified',
        evidence,
        report: grade(daily.test(answer)),
      };
    },
  },
];
