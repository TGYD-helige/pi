import { answerPreview, type DriveResult, type FailureMode } from '../src/pi-harness.js';
import type { DesktopObserverSnapshot, DesktopTask, TaskVerdict } from './tasks.js';

export interface Row {
  task: string;
  question: string;
  gold: string;
  success: number;
  hasCheck: boolean;
  verdict: TaskVerdict;
  turns: number;
  toolCalls: number;
  durationMs: number;
  totalTokens?: number;
  failureMode: FailureMode;
  answer: string;
  blob: string;
  error?: string;
}

export function verdictPassed(verdict: TaskVerdict): boolean {
  return verdict.outcome === 'pass' && verdict.behavior === 'pass' && verdict.report === 'pass';
}

export function scoreTask(
  task: DesktopTask,
  drive: DriveResult,
  observerState: DesktopObserverSnapshot,
): Row {
  const verdict = task.evaluate(drive.answer, observerState);
  if (drive.toolSequenceTruncated) {
    verdict.behavior = 'unverified';
    verdict.evidence.push('Incomplete tool sequence');
  }
  if (drive.failureMode !== 'ok') {
    verdict.report = 'unverified';
    verdict.evidence.push(`run=${drive.failureMode}`);
    if (!drive.toolCalls) verdict.behavior = 'unverified';
  }
  const success = Number(drive.failureMode === 'ok' && verdictPassed(verdict));
  const failureMode =
    drive.failureMode !== 'ok' || success
      ? drive.failureMode
      : drive.sawToolError
        ? 'tool-error'
        : 'check-failed';

  const answer = answerPreview(drive.answer);
  return {
    task: task.id,
    question: task.instruction,
    gold: task.gold,
    success,
    hasCheck: true,
    verdict,
    turns: drive.turns,
    toolCalls: drive.toolCalls,
    durationMs: drive.durationMs,
    ...(drive.totalTokens !== undefined ? { totalTokens: drive.totalTokens } : {}),
    failureMode,
    answer,
    blob: `FINAL ANSWER: ${answer}\n\nOBSERVED:\n${drive.observed}`,
    ...(drive.error ? { error: drive.error } : {}),
  };
}
