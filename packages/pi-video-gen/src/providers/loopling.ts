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
import { checkBeforeSubmit, isTaskId, requestFingerprint, taskHandle } from '../request.js';
import {
  CancelledError,
  downloadTo,
  readProviderJson,
  readTaskStatusJson,
  sleep,
} from '../task.js';
import type {
  ProviderModel,
  RemoteTaskHandle,
  RemoteTaskStatus,
  ResolvedProvider,
  VideoProviderAdapter,
} from '../types.js';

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

const SUBMIT_RETRY_DELAYS_MS = [2000, 8000];
const MAX_JSON_BYTES = 64 * 1024;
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

async function readPayload(res: Response): Promise<LooplingTask> {
  return (await readProviderJson(res, MAX_JSON_BYTES)) as LooplingTask;
}

/** Redirects are refused so the key never follows one to another host. */
async function send(
  provider: ResolvedProvider,
  path: string,
  init: { method?: 'POST'; headers?: Record<string, string>; body?: string | FormData },
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Response> {
  if (!provider.apiKey) {
    throw missingKeyError(provider);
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
    const onAbort = () =>
      reject(
        signal.reason?.name === 'TimeoutError'
          ? new VideoGenError(
              'Frame upload timed out. No clip was submitted.',
              'loopling: upload timeout',
              signal.reason,
            )
          : new CancelledError(),
      );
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
      body.append('file', new Blob([await readFile(path, { signal })]), 'frame');
      res = await send(provider, '/files', { method: 'POST', body }, fetchImpl, signal);
      if (res.ok) {
        const { id } = await readPayload(res);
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
    throw httpStatusError(provider, 'frame upload', res.status, await readRefusal(res));
  });
  lastUpload = upload.catch(() => {});
  return orCancelled(upload, signal);
}

/** With a first frame most models take its shape when no ratio is sent; two do not. */
function aspectRatioFor(model: string, asked: string | undefined, hasFirstFrame: boolean) {
  if (!hasFirstFrame || model === 'kling-4.5') return asked; // kling-4.5: fixed ratios only
  return model === 'happywan' ? 'adaptive' : undefined;
}

async function submitOnce(
  provider: ResolvedProvider,
  post: () => Promise<Response>,
  idempotencyKey: string,
): Promise<string> {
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
    throw httpStatusError(provider, 'submit', res.status, refusal);
  }
  const task = await readPayload(res).catch(() => null);
  if (!isTaskId(task?.id)) throw ambiguous(new Error('no task id'));
  return task.id;
}

export const imageFormats = ['png', 'jpg', 'webp'] as const;
export const label = 'loopling';
export const baseUrl = 'https://loopling.ai/v1';

export function validateBaseUrl(url: string, settingsPath: string): void {
  if (url !== baseUrl) {
    throw new VideoGenError(
      `Remove "${settingsPath}": the loopling API key is only sent to ${baseUrl}.`,
      'config: loopling endpoint is fixed',
    );
  }
}

export const adapter: VideoProviderAdapter = {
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
    checkBeforeSubmit(signal);
    const idempotencyKey = randomUUID();
    const headers = { 'content-type': 'application/json', 'idempotency-key': idempotencyKey };
    const post = () =>
      send(provider, '/video/generations', { method: 'POST', headers, body }, fetchImpl, signal);

    let unclear: AmbiguousSubmitError | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        const id = await submitOnce(provider, post, idempotencyKey);
        return taskHandle(provider, id, requestFingerprint(remoteModelId, params));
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
    try {
      const path = `/video/generations/${encodeURIComponent(handle.taskId)}`;
      res = await send(provider, path, {}, fetchImpl, signal);
    } catch (error) {
      throw error instanceof VideoGenError ? error : networkError(provider, 'inspect', error);
    }
    if (!res.ok) throw httpStatusError(provider, 'inspect', res.status, await readRefusal(res));

    const task = (await readTaskStatusJson(res, MAX_JSON_BYTES)) as LooplingTask;
    switch (task?.status) {
      case 'queued':
      case 'running': {
        const estimate = task.estimated_seconds;
        const delay =
          typeof estimate === 'number' && Number.isFinite(estimate) ? estimate * 100 : 0;
        return {
          phase: task.status === 'queued' ? 'pending' : 'running',
          // The API asks for 5 s between polls, or a tenth of its estimate when that is longer.
          pollAfterMs: Math.min(60_000, Math.max(MIN_POLL_INTERVAL_MS, delay)),
          pollUntil: Date.parse(task.deadline_at ?? '') + DEADLINE_GRACE_MS || undefined,
        };
      }
      case 'succeeded':
        if (!task.video?.url) {
          throw new VideoGenError(
            'The clip was made, but loopling returned no download URL. Check the provider console. If the file expired, start a new job only after approving a new charge and reuse any saved clips.',
            'loopling inspect: succeeded without url',
          );
        }
        return { phase: 'succeeded', videoUrl: task.video.url };
      case 'failed':
        return { phase: 'failed', message: task.error?.message ?? 'unknown provider error' };
      case 'cancelled':
        return { phase: 'cancelled' };
      default:
        throw new VideoGenError(
          `The provider returned an unknown task status. Task id kept for support: ${handle.taskId}.`,
          'loopling inspect: unknown status',
        );
    }
  },

  downloadTo,

  /** Only a clip still waiting for its render can be cancelled; any other answer means it runs on. */
  async cancel(provider, handle, fetchImpl, signal): Promise<{ cancelled: boolean }> {
    const path = `/video/generations/${encodeURIComponent(handle.taskId)}/cancel`;
    const res = await send(provider, path, { method: 'POST' }, fetchImpl, signal);
    await res.body?.cancel().catch(() => {});
    return { cancelled: res.ok };
  },
};

const LOOPLING_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'];

/** loopling's video models: id, seconds, resolutions, frames taken (2 = first and last), ratios. */
const LOOPLING_MODELS: [string, [number, number], string[], 0 | 1 | 2, string[]?][] = [
  ['pixverse-v7', [4, 60], ['480p', '720p', '1080p', '2k'], 1, [...LOOPLING_RATIOS, '3:2', '2:3']],
  ['omni-1.2-flash', [3, 15], ['720p', '1080p', '4k'], 2, ['16:9', '9:16']],
  ['seedance-2.6', [4, 30], ['720p', '1080p', '4k'], 2],
  ['seedance-2.6-flash', [4, 30], ['480p', '720p', '1080p'], 2],
  ['muse-video-2', [4, 30], ['720p'], 1],
  ['kling-4.5', [3, 45], ['480p', '1080p'], 2],
  ['kling-4.0', [4, 30], ['720p', '1080p'], 2, ['16:9', '1:1', '9:16', '21:9']],
  ['seedance-2.0-mini', [4, 15], ['480p', '720p'], 2],
  ['happywan', [2, 45], ['480p', '720p', '1080p'], 2],
  ['magi-2', [4, 30], ['1080p'], 0],
  ['seedance-2.5-flash', [4, 30], ['480p', '720p'], 2],
  ['seedance-2.5', [4, 30], ['480p', '720p', '1080p', '4k'], 2],
  ['seedance-2.0', [4, 15], ['480p', '720p', '1080p', '4k'], 2],
  ['seedance-2.0-fast', [4, 15], ['480p', '720p'], 2],
];

// Per https://loopling.ai/v1/models (2026-12). The prefix keeps these ids apart from the vendors' own.
export const models = LOOPLING_MODELS.map(
  ([id, durations, resolutions, frames, aspectRatios = LOOPLING_RATIOS]): ProviderModel => ({
    id: `loopling/${id}`,
    aliases: [],
    listOrder: 33,
    preferCustomProvider: true,
    capabilities: {
      maxReferenceImages: frames,
      durations,
      resolutions,
      aspectRatios,
      nativeAudio: true,
      supportsFirstLastFrame: frames === 2,
    },
    defaultResolution: resolutions.includes('720p') ? '720p' : '1080p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  }),
);
