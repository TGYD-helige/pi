import { readErrorBodyText } from '@amaster.ai/pi-shared';
import {
  AmbiguousSubmitError,
  httpStatusError,
  missingKeyError,
  networkError,
  RemoteTaskNotFoundError,
  throwHttpStatusError,
  VideoGenError,
} from '../errors.js';
import {
  checkBeforeSubmit,
  imageFileToDataUri,
  isTaskId,
  requestFingerprint,
  taskHandle,
} from '../request.js';
import { downloadTo, readProviderJson, readTaskStatusJson } from '../task.js';
import type {
  ProviderModel,
  RemoteTaskHandle,
  RemoteTaskStatus,
  VideoProviderAdapter,
} from '../types.js';

/**
 * Kling (Kuaishou) video generation — official Kling API 2.0.
 *
 *   POST {baseUrl}/text-to-video/{model}          { prompt, settings, options }
 *   POST {baseUrl}/image-to-video/{model}         { contents, settings, options }
 *   GET  {baseUrl}/tasks?task_ids={id}            → data[0].status / outputs[].url
 *
 * Verified against the official docs (kling.ai/document-api, 2026-07):
 * - Auth: `Authorization: Bearer {apiKey}` — the older JWT ak/sk scheme is legacy.
 * - The model lives in the PATH (`kling-3.0-turbo`, `kling-3.0`), not the body.
 * - t2v takes a plain `prompt` string; i2v takes a `contents` array
 *   (prompt + first_frame [+ last_frame]). i2v follows the frame's ratio, so
 *   aspect_ratio is t2v-only.
 * - `options.external_task_id` is a client-provided, account-unique id that is
 *   QUERYABLE (GET /tasks?external_task_ids=…) — we set it to our request
 *   fingerprint, so an ambiguous submit failure can be resolved by lookup
 *   instead of blindly resubmitting a paid task. See recoverByExternalId().
 * - Kling 3.0 (Omni) adds last_frame, audio: "native"|"off", and 4k; the 3.0
 *   Turbo is first-frame-only and silent.
 * - Default base is api-singapore.klingai.com (the documented current domain);
 *   China-region accounts can point baseUrl at their regional endpoint.
 */

// An empty lookup can race task creation. Only a recovered handle settles an ambiguous submit.
async function resolveAmbiguous(
  provider: { apiKey?: string | undefined; baseUrl: string },
  fp: string,
  taskType: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  cause?: unknown,
): Promise<RemoteTaskHandle> {
  const r = await tryRecoverByExternalId(provider, fp, taskType, fetchImpl);
  if (r) return r;
  if (signal?.aborted && signal.reason?.name !== 'TimeoutError') {
    throw new AmbiguousSubmitError(
      'Cancelled before we could verify whether the task was created. A paid task MAY exist — check the Kling console for this external id before retrying, or you may be billed twice.',
      'kling submit: aborted, recovery unknown',
      signal?.reason ?? cause,
    );
  }
  throw new AmbiguousSubmitError(
    'The external id lookup could not confirm task creation. A paid task MAY exist — check the Kling console before retrying to avoid double billing.',
    'kling submit: ambiguous, recovery unknown',
    cause,
  );
}

type KlingEnvelope<T> = { code?: number; message?: string; data?: T };

function checkEnvelope<T>(envelope: KlingEnvelope<T>, action: string): T {
  if (envelope.code !== 0) {
    throw new VideoGenError(
      `Kling ${action} rejected the request (code ${envelope.code ?? 'unknown'}). Check the model name and parameters.`,
      `kling ${action}: code ${envelope.code ?? 'unknown'}`,
    );
  }
  return envelope.data as T;
}

type KlingTask = {
  id?: string;
  external_task_id?: string;
  status?: string;
  message?: string;
  outputs?: { type?: string; url?: string }[];
};

function mapTask(task: KlingTask, handle: RemoteTaskHandle): RemoteTaskStatus {
  switch (task.status) {
    case 'submitted':
      return { phase: 'pending' };
    case 'processing':
      return { phase: 'running' };
    case 'succeeded': {
      const videoUrl = task.outputs?.find((o) => o.type === 'video')?.url;
      if (!videoUrl) {
        throw new VideoGenError(
          'The task succeeded but returned no video URL. Report this with the task id.',
          'kling inspect: succeeded without url',
        );
      }
      return { phase: 'succeeded', videoUrl };
    }
    case 'failed':
      return { phase: 'failed', message: task.message ?? 'unknown provider error' };
    default:
      throw new VideoGenError(
        `The provider returned an unknown task status. Task id kept for support: ${handle.taskId}.`,
        'kling inspect: unknown status',
      );
  }
}

export const imageFormats = ['png', 'jpg'] as const;
export const label = 'Kling';
export const baseUrl = 'https://api-singapore.klingai.com';
export const trustMediaHost = true;

export const adapter: VideoProviderAdapter = {
  async submit(provider, remoteModelId, params, fetchImpl, signal): Promise<RemoteTaskHandle> {
    if (!provider.apiKey) throw missingKeyError('kling', provider.apiKeyPath);

    if (params.lastFramePath && !params.firstFramePath) {
      throw new VideoGenError(
        'A last frame requires a first frame.',
        'kling: last frame without first frame',
      );
    }

    const taskType = params.firstFramePath ? 'image-to-video' : 'text-to-video';
    const fp = requestFingerprint(remoteModelId, params);
    const isV4 =
      remoteModelId === 'kling-4.0' ||
      remoteModelId === 'kling-4.0-flash' ||
      remoteModelId === 'kling-4.5-preview';

    const settings: Record<string, unknown> = {};
    if (params.resolution) settings.resolution = params.resolution;
    if (params.durationSec != null) settings.duration = params.durationSec;
    // Kling 4.x text-to-video / image-to-video endpoints generate native audio
    // automatically and do not accept a settings.audio toggle.
    if (!isV4 && params.generateAudio === true) settings.audio = 'native';

    const body: Record<string, unknown> = {
      settings,
      options: { external_task_id: fp, watermark_info: { enabled: false } },
    };
    if (taskType === 'text-to-video') {
      body.prompt = params.prompt;
      if (params.aspectRatio) settings.aspect_ratio = params.aspectRatio;
    } else {
      const contents: Record<string, unknown>[] = [{ type: 'prompt', text: params.prompt }];
      contents.push({
        type: 'first_frame',
        url: await imageFileToDataUri(params.firstFramePath!, imageFormats, signal),
        ...(isV4 ? { id: 'first_frame' } : {}),
      });
      if (params.lastFramePath) {
        contents.push({
          type: 'last_frame',
          url: await imageFileToDataUri(params.lastFramePath, imageFormats, signal),
          ...(isV4 ? { id: 'last_frame' } : {}),
        });
      }
      body.contents = contents;
    }

    checkBeforeSubmit(signal);
    let res: Response;
    try {
      res = await fetchImpl(`${provider.baseUrl}/${taskType}/${remoteModelId}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${provider.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: signal ?? null,
      });
    } catch (error) {
      // Network failure = ambiguous. Recover via external-id lookup (fresh
      // timeout, never the caller's possibly-aborted signal).
      return resolveAmbiguous(provider, fp, taskType, fetchImpl, signal, error);
    }
    if (!res.ok) {
      const bodyText = await readErrorBodyText(res, 4096);
      if (res.status >= 500) {
        return resolveAmbiguous(
          provider,
          fp,
          taskType,
          fetchImpl,
          signal,
          Object.assign(new Error(bodyText ?? ''), { status: res.status }),
        );
      }
      throw httpStatusError('kling', 'submit', res.status, bodyText);
    }

    // Only an explicit numeric rejection rules out a charge. Recover malformed replies by external id.
    let json: KlingEnvelope<{ id?: string }>;
    try {
      json = (await readProviderJson(res)) as KlingEnvelope<{ id?: string }>;
      if (!Number.isInteger(json?.code) || (json.code === 0 && !isTaskId(json.data?.id))) {
        throw new Error('Malformed Kling submit response');
      }
    } catch (error) {
      return resolveAmbiguous(provider, fp, taskType, fetchImpl, signal, error);
    }
    return taskHandle('kling', checkEnvelope(json, 'submit').id, fp, { taskType });
  },

  async inspect(provider, handle, fetchImpl, signal): Promise<RemoteTaskStatus> {
    if (!provider.apiKey) throw missingKeyError('kling', provider.apiKeyPath);

    let res: Response;
    try {
      res = await fetchImpl(
        `${provider.baseUrl}/tasks?task_ids=${encodeURIComponent(handle.taskId)}`,
        {
          headers: { authorization: `Bearer ${provider.apiKey}` },
          signal: signal ?? null,
        },
      );
    } catch (error) {
      throw networkError('kling', 'inspect', error);
    }
    if (!res.ok) await throwHttpStatusError(res, 'kling', 'inspect');

    const json = (await readTaskStatusJson(res)) as KlingEnvelope<KlingTask[]>;
    const tasks = checkEnvelope(json, 'inspect');
    const task = Array.isArray(tasks) ? tasks.find((t) => t.id === handle.taskId) : undefined;
    if (!task) {
      throw new RemoteTaskNotFoundError(
        `Task ${handle.taskId} not found on the provider (results are cleared after 30 days). Start a fresh generation.`,
        'kling inspect: task not found',
      );
    }
    return mapTask(task, handle);
  },

  downloadTo,

  // cancel: no documented task-cancellation endpoint on Kling API 2.0.
};

// The submission signal may already be aborted. Bound this independent lookup separately.
export async function tryRecoverByExternalId(
  provider: { apiKey?: string | undefined; baseUrl: string },
  fp: string,
  taskType: string,
  fetchImpl: typeof fetch,
  timeoutMs = 10_000,
): Promise<RemoteTaskHandle | undefined> {
  try {
    const res = await fetchImpl(`${provider.baseUrl}/tasks?external_task_ids=${fp}`, {
      headers: { authorization: `Bearer ${provider.apiKey!}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return;
    const json = (await readTaskStatusJson(res)) as KlingEnvelope<KlingTask[]>;
    if (json?.code !== 0 || !Array.isArray(json.data) || json.data.length !== 1) return;
    const task = json.data[0];
    if (!isTaskId(task?.id)) return;
    if (task.external_task_id !== undefined && task.external_task_id !== fp) return;
    return taskHandle('kling', task.id, fp, { taskType });
  } catch {
    return;
  }
}

export const models: ProviderModel[] = [
  {
    // Verified against kling.ai/document-api (2026-12): 3-45s, 480p (Draft Mode)
    // or 1080p, always-on native audio (no settings.audio field), first/last frames.
    id: 'kling-4.5-preview',
    aliases: [],
    listOrder: 10,
    preferCustomProvider: true,
    capabilities: {
      maxReferenceImages: 2,
      durations: [3, 45],
      resolutions: ['480p', '1080p'],
      aspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '1080p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'kling-4.0',
    aliases: [],
    listOrder: 11,
    capabilities: {
      maxReferenceImages: 2,
      durations: [3, 30],
      resolutions: ['720p', '1080p', '4k'],
      aspectRatios: ['16:9', '9:16', '1:1', '21:9', '4:3', '3:4'],
      nativeAudio: false,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '1080p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'kling-4.0-flash',
    aliases: [],
    listOrder: 12,
    capabilities: {
      maxReferenceImages: 1,
      durations: [3, 20],
      resolutions: ['720p'],
      aspectRatios: ['16:9', '9:16', '1:1', '21:9', '4:3', '3:4'],
      nativeAudio: false,
      supportsFirstLastFrame: false,
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    // Verified against kling.ai/document-api (2026-07): model id is the URL
    // path segment. Turbo: first-frame only, silent, 720p/1080p.
    id: 'kling-3.0-turbo',
    aliases: ['kling-v3-turbo'],
    listOrder: 13,
    capabilities: {
      maxReferenceImages: 1,
      durations: [3, 15],
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16', '1:1'],
      nativeAudio: false,
      supportsFirstLastFrame: false,
    },
    defaultResolution: '1080p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    // Kling 3.0 "Omni": last_frame, native audio, 4k.
    id: 'kling-3.0',
    aliases: ['kling-v3-omni', 'kling-3.0-omni'],
    listOrder: 14,
    capabilities: {
      maxReferenceImages: 2,
      durations: [3, 15],
      resolutions: ['720p', '1080p', '4k'],
      aspectRatios: ['16:9', '9:16', '1:1'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '1080p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
];
