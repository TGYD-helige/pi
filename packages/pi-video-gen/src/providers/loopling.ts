import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { readErrorBodyText } from '@amaster.ai/pi-shared';
import {
  AmbiguousSubmitError,
  httpStatusError,
  missingKeyError,
  networkError,
  safeBasename,
  VideoGenError,
} from '../errors.js';
import type {
  RemoteTaskHandle,
  RemoteTaskStatus,
  ResolvedProvider,
  VideoFileMeta,
  VideoProviderAdapter,
} from '../types.js';
import { requestFingerprint } from './request.js';
import { CancelledError, downloadFile, sleep } from './task.js';

/**
 * loopling video generation API.
 *
 *   POST {baseUrl}/files                          → { id } (a frame, named by this id below)
 *   POST {baseUrl}/video/generations              → 202 { id }
 *   GET  {baseUrl}/video/generations/{id}         → status / deadline_at / video.url / error
 *   POST {baseUrl}/video/generations/{id}/cancel  → 200, or 409 once a render has started
 *
 * Docs: https://loopling.ai/developers/docs
 *
 * - Every error the API gives reads `{ error: { type, message } }`. On submit such an answer is
 *   final and uncharged, except 409 and 500. Those two, a gateway page and a lost connection leave
 *   the outcome unknown: the same body goes out again under the same Idempotency-Key, which returns
 *   the clip already started instead of starting another. Still unknown ⇒ parked as ambiguous.
 * - A running task names the latest moment it can end (`deadline_at`), which may be later than the
 *   shared polling budget.
 * - `video.url` is a signed link, read without the API key. A finished clip can be collected again.
 */

export const LOOPLING_DEFAULT_BASE_URL = 'https://loopling.ai/v1';

const SUBMIT_RETRY_DELAYS_MS = [2000, 8000];
const MIN_POLL_INTERVAL_MS = 5000;
const DEADLINE_GRACE_MS = 60_000;

type LooplingTask = {
  id?: unknown;
  status?: string;
  estimated_seconds?: number;
  deadline_at?: string;
  video?: { url?: string };
  error?: { message?: string };
};

/** Redirects are refused so the key never follows one to another host. */
async function send(
  provider: ResolvedProvider,
  path: string,
  init: { method?: 'POST'; headers?: Record<string, string>; body?: string | FormData },
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Response> {
  if (!provider.apiKey) {
    throw missingKeyError('loopling', 'LOOPLING_API_KEY', provider.apiKeyPath);
  }
  return fetchImpl(`${provider.baseUrl}${path}`, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${provider.apiKey}` },
    redirect: 'error',
    signal: signal ?? null,
  });
}

/** The API's own words for a refusal; undefined when the answer did not come from the API. */
async function readRefusal(res: Response): Promise<string | undefined> {
  const text = await readErrorBodyText(res, 4096);
  try {
    const { error } = JSON.parse(text ?? '');
    if (typeof error.type === 'string' && typeof error.message === 'string') return error.message;
  } catch {
    // A gateway page or an empty body.
  }
  return undefined;
}

let lastUpload: Promise<unknown> = Promise.resolve();

/** `work`, or a CancelledError as soon as `signal` aborts. */
function orCancelled<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CancelledError());
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Upload a frame and return its file id. One at a time, however many clips run together.
 * A cancelled clip leaves the queue at once; the next upload still waits for the one that runs.
 */
function uploadFrame(
  provider: ResolvedProvider,
  path: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const upload = lastUpload.then(async () => {
    if (signal?.aborted) throw new CancelledError();
    let res: Response;
    try {
      const body = new FormData();
      body.append('file', new Blob([await readFile(path)]), 'frame');
      res = await send(provider, '/files', { method: 'POST', body }, fetchImpl, signal);
      if (res.ok) {
        const { id } = (await res.json()) as { id?: unknown };
        if (typeof id === 'string' && id) return id;
        throw new Error('no file id');
      }
    } catch (error) {
      if (error instanceof VideoGenError) throw error;
      throw new VideoGenError(
        `Uploading ${safeBasename(path)} to loopling failed. No clip was submitted; retry.`,
        'loopling: frame upload failed',
        error,
      );
    }
    throw httpStatusError('loopling', 'frame upload', res.status, await readRefusal(res));
  });
  lastUpload = upload.catch(() => {});
  return orCancelled(upload, signal);
}

/** With a first frame most models take its shape when no ratio is sent; two do not. */
function aspectRatioFor(model: string, asked: string | undefined, hasFirstFrame: boolean) {
  if (!hasFirstFrame || model === 'kling-4.5') return asked; // kling-4.5: fixed ratios only
  return model === 'happywan' ? 'adaptive' : undefined;
}

async function submitOnce(post: () => Promise<Response>, idempotencyKey: string): Promise<string> {
  const ambiguous = (cause: unknown) =>
    new AmbiguousSubmitError(
      'loopling did not confirm whether it took this request (network error or server error). A paid clip MAY exist — check https://loopling.ai/developers/usage before starting another.',
      `loopling submit: ambiguous outcome (Idempotency-Key ${idempotencyKey})`,
      cause,
    );
  let res: Response;
  try {
    res = await post();
  } catch (error) {
    throw error instanceof VideoGenError ? error : ambiguous(error);
  }
  if (!res.ok) {
    const refusal = await readRefusal(res);
    if (refusal === undefined || res.status === 409 || res.status === 500) {
      throw ambiguous(Object.assign(new Error(refusal ?? ''), { status: res.status }));
    }
    throw httpStatusError('loopling', 'submit', res.status, refusal);
  }
  const task = (await res.json().catch(() => null)) as LooplingTask | null;
  if (typeof task?.id !== 'string' || !task.id) throw ambiguous(new Error('no task id'));
  return task.id;
}

export const looplingAdapter: VideoProviderAdapter = {
  async submit(provider, remoteModelId, params, fetchImpl, signal): Promise<RemoteTaskHandle> {
    if (params.lastFramePath && !params.firstFramePath) {
      throw new VideoGenError(
        'loopling requires a first frame when a last frame is given. Add firstFrame or remove lastFrame.',
        'loopling: last frame without first frame',
      );
    }
    if (params.referenceImagePaths?.length) {
      throw new VideoGenError(
        'Reference images are not supported on loopling here. Use firstFrame/lastFrame instead.',
        'loopling: reference images unsupported',
      );
    }

    const model = remoteModelId.replace(/^loopling\//, '');
    const upload = (path: string) => uploadFrame(provider, path, fetchImpl, signal);
    const body = JSON.stringify({
      model,
      prompt: params.prompt,
      duration: params.durationSec,
      resolution: params.resolution?.toLowerCase(),
      aspect_ratio: aspectRatioFor(model, params.aspectRatio, !!params.firstFramePath),
      generate_audio: params.generateAudio,
      first_frame_url: params.firstFramePath && (await upload(params.firstFramePath)),
      last_frame_url: params.lastFramePath && (await upload(params.lastFramePath)),
      metadata: { client: 'pi-video-gen' },
    });
    const idempotencyKey = randomUUID();
    const headers = { 'content-type': 'application/json', 'idempotency-key': idempotencyKey };
    const post = () =>
      send(provider, '/video/generations', { method: 'POST', headers, body }, fetchImpl, signal);

    let unclear: AmbiguousSubmitError | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        return {
          taskId: await submitOnce(post, idempotencyKey),
          submittedAt: new Date().toISOString(),
          requestFingerprint: requestFingerprint(remoteModelId, params),
        };
      } catch (error) {
        // From the first unclear answer on, only a task id settles it: a refused or cancelled
        // repeat says nothing about the request before it.
        if (error instanceof AmbiguousSubmitError) unclear ??= error;
        const delay = SUBMIT_RETRY_DELAYS_MS[attempt];
        if (!unclear || delay === undefined) throw unclear ?? error;
        await sleep(delay, signal).catch(() => {
          throw unclear;
        });
      }
    }
  },

  async inspect(provider, handle, fetchImpl, signal): Promise<RemoteTaskStatus> {
    let res: Response;
    let task: LooplingTask | null = null;
    try {
      const path = `/video/generations/${encodeURIComponent(handle.taskId)}`;
      res = await send(provider, path, {}, fetchImpl, signal);
      if (res.ok) task = (await res.json()) as LooplingTask;
    } catch (error) {
      throw error instanceof VideoGenError ? error : networkError('loopling', 'inspect', error);
    }
    if (!res.ok) throw httpStatusError('loopling', 'inspect', res.status, await readRefusal(res));

    switch (task?.status) {
      case 'queued':
      case 'running':
        return {
          phase: task.status === 'queued' ? 'pending' : 'running',
          // The API asks for 5 s between polls, or a tenth of its estimate when that is longer.
          pollAfterMs: Math.max(MIN_POLL_INTERVAL_MS, (task.estimated_seconds ?? 0) * 100),
          pollUntil: Date.parse(task.deadline_at ?? '') + DEADLINE_GRACE_MS || undefined,
        };
      case 'succeeded':
        if (!task.video?.url) {
          throw new VideoGenError(
            'The clip was made, but loopling no longer holds its file.',
            'loopling inspect: succeeded without url',
          );
        }
        return { phase: 'succeeded', videoUrl: task.video.url };
      case 'failed':
        return { phase: 'failed', message: task.error?.message ?? 'unknown provider error' };
      case 'cancelled':
        return { phase: 'failed', message: 'task was cancelled on the provider' };
      default:
        throw new VideoGenError(
          `The provider returned an unknown task status. Task id kept for support: ${handle.taskId}.`,
          'loopling inspect: unknown status',
        );
    }
  },

  async downloadTo(
    provider,
    _handle,
    videoUrl,
    destPath,
    fetchImpl,
    signal,
  ): Promise<VideoFileMeta> {
    return downloadFile({ url: videoUrl, destPath, fetchImpl, provider, signal });
  },

  /** Only a clip still waiting for its render can be cancelled; any other answer means it runs on. */
  async cancel(provider, handle, fetchImpl, signal): Promise<{ cancelled: boolean }> {
    const path = `/video/generations/${encodeURIComponent(handle.taskId)}/cancel`;
    const res = await send(provider, path, { method: 'POST' }, fetchImpl, signal);
    return { cancelled: res.ok };
  },
};
