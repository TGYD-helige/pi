import {
  AmbiguousSubmitError,
  RemoteTaskNotFoundError,
  toLogSummary,
  VideoGenError,
} from '../errors.js';
import { checkBeforeSubmit, isTaskId, requestFingerprint } from '../request.js';
import { pollTask, type SubmissionLimiter } from '../task.js';
import type {
  GenerateVideoParams,
  RemoteTaskHandle,
  ResolvedModel,
  ResolvedProvider,
  VideoProviderAdapter,
} from '../types.js';

// Queueing consumes the same deadline as preparation and the paid request.
// Do not checkpoint an ambiguous submission until a slot has been acquired.
export async function acquireSubmission(limiter: SubmissionLimiter, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(300_000);
  const budget = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    await limiter.acquire(budget);
  } catch (error) {
    checkBeforeSubmit(budget);
    throw error;
  }
  checkBeforeSubmit(budget);
  return budget;
}

type Submission = { requestFingerprint: string } & (
  | { state: 'ambiguous'; error?: string }
  | { state: 'failed'; error: string }
  | { state: 'submitted'; handle: RemoteTaskHandle }
);

/** Both job formats must checkpoint synchronously on either side of a paid request. */
export async function submitTask(
  adapter: VideoProviderAdapter,
  { provider, remoteId }: ResolvedModel,
  params: GenerateVideoParams,
  signal: AbortSignal,
  save: (submission: Submission) => void,
) {
  checkBeforeSubmit(signal);
  const fingerprint = requestFingerprint(remoteId, params);
  save({ state: 'ambiguous', requestFingerprint: fingerprint });
  let handle: RemoteTaskHandle;
  try {
    handle = await adapter.submit(provider, remoteId, params, fetch, signal);
    if (!isTaskId(handle.taskId) || handle.requestFingerprint !== fingerprint) {
      throw new AmbiguousSubmitError(
        'The provider returned an invalid task handle. Check the provider console before retrying.',
        'submit: invalid handle',
      );
    }
  } catch (cause) {
    // An unclassified transport or adapter failure cannot prove the request was refused.
    const error =
      cause instanceof VideoGenError
        ? cause
        : new AmbiguousSubmitError(
            'The provider did not confirm the submission. Check the provider console before retrying.',
            'submit: unknown outcome',
            cause,
          );
    save({
      state: error instanceof AmbiguousSubmitError ? 'ambiguous' : 'failed',
      requestFingerprint: fingerprint,
      error: toLogSummary(error),
    });
    throw error;
  }
  // A failed write here must leave the earlier ambiguous record intact.
  const submitted = { state: 'submitted' as const, handle, requestFingerprint: fingerprint };
  save(submitted);
  return submitted;
}

type ExistingTask = {
  adapter: VideoProviderAdapter;
  provider: ResolvedProvider;
  handle: RemoteTaskHandle;
};

/** A resume has no model inputs and cannot submit. */
export async function collectTask({
  adapter,
  provider,
  handle,
  videoPath,
  signal,
  onTick,
  onDownload,
}: ExistingTask & {
  videoPath: string;
  signal: AbortSignal | undefined;
  onTick?: (attempt: number, phase: string) => void;
  onDownload: () => void;
}) {
  if (!isTaskId(handle.taskId)) {
    throw new RemoteTaskNotFoundError('The saved task ID is unusable.', 'inspect: invalid task ID');
  }
  const result = await pollTask({
    checkTimeoutMs: adapter.inspectTimeoutMs ?? 30_000,
    check: (pollSignal) => adapter.inspect(provider, handle, fetch, pollSignal),
    signal,
    onTick,
  });
  onDownload();
  return adapter.downloadTo(provider, handle, result.videoUrl, videoPath, fetch, signal);
}

/** Only an affirmative response permits discarding the existing handle. */
export async function cancelTask(
  { adapter, provider, handle }: ExistingTask,
  signal = AbortSignal.timeout(10_000),
): Promise<boolean> {
  if (signal.aborted || !adapter.cancel || !isTaskId(handle.taskId)) return false;
  try {
    const result = await adapter.cancel(provider, handle, fetch, signal);
    return result.cancelled === true;
  } catch {
    console.error('[pi-video-gen] remote cancel failed');
    return false;
  }
}
