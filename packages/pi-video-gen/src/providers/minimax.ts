import { readErrorBodyText } from '@amaster.ai/pi-shared';
import {
  AmbiguousSubmitError,
  httpStatusError,
  missingKeyError,
  networkError,
  throwHttpStatusError,
  VideoGenError,
} from '../errors.js';
import {
  checkBeforeSubmit,
  imageFileToDataUri,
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
 * MiniMax video generation API v2 (MiniMax-H3).
 *
 *   POST {baseUrl}/v2/video_generation              → { task_id }
 *   GET  {baseUrl}/v2/query/video_generation/{id}   → task.status / task.content.url
 *
 * Docs: https://platform.minimax.io/docs/api-reference/video-generation-v2-create
 * (China mirror: platform.minimaxi.com — same schema, host api.minimaxi.com).
 *
 * - Auth: `Authorization: Bearer {apiKey}`; keys are REGION-LOCKED — an
 *   international (minimax.io) key 401s on api.minimaxi.com and vice versa.
 * - The prompt and frames ride in a multimodal `content` array: one required
 *   `text` item plus `image_url` items carrying a `role`
 *   (first_frame / last_frame / reference_image). Images may be public URLs
 *   or base64 data URIs — we always send data URIs read from local files.
 * - `ratio`: REQUIRED and non-adaptive for text-to-video; IGNORED (forced
 *   adaptive) once a first frame is present; optional for reference-only.
 * - v2 has NO audio toggle, NO idempotency/external-task-id field and NO
 *   documented cancel endpoint — an ambiguous submit is parked for manual
 *   resolution, never auto-retried (same policy as dashscope/newapi).
 * - The result URL at task.content.url is a time-limited CDN link — download
 *   promptly. Tasks are queryable for 7 days.
 */

// International default; mainland-China accounts set baseUrl to
// https://api.minimaxi.com (keys do not work cross-region).

function ambiguousSubmitError(error?: unknown): AmbiguousSubmitError {
  return new AmbiguousSubmitError(
    'Task creation failed with an ambiguous result (network error or server 5xx). The provider MAY have created a paid task — check the MiniMax console before retrying to avoid double billing.',
    'minimax submit: ambiguous outcome',
    error,
  );
}

type MinimaxTask = {
  id?: string;
  status?: string;
  error?: { code?: string; message?: string };
  content?: { url?: string };
};

function mapTask(task: MinimaxTask, handle: RemoteTaskHandle): RemoteTaskStatus {
  switch (task.status) {
    case 'queued':
      return { phase: 'pending' };
    case 'running':
      return { phase: 'running' };
    case 'succeeded': {
      const videoUrl = task.content?.url;
      if (!videoUrl) {
        throw new VideoGenError(
          'The task succeeded but returned no video URL. Report this with the task id.',
          'minimax inspect: succeeded without url',
        );
      }
      return { phase: 'succeeded', videoUrl };
    }
    case 'failed':
      return { phase: 'failed', message: task.error?.message ?? 'unknown provider error' };
    case 'cancelled':
      return { phase: 'failed', message: 'task was cancelled on the provider' };
    default:
      throw new VideoGenError(
        `The provider returned an unknown task status. Task id kept for support: ${handle.taskId}.`,
        'minimax inspect: unknown status',
      );
  }
}

export const imageFormats = ['png', 'jpg', 'webp'] as const;
export const label = 'MiniMax';
export const baseUrl = 'https://api.minimax.io';
export const trustMediaHost = true;

export const adapter: VideoProviderAdapter = {
  async submit(provider, remoteModelId, params, fetchImpl, signal): Promise<RemoteTaskHandle> {
    if (!provider.apiKey) {
      throw missingKeyError('minimax', provider.apiKeyPath);
    }
    if (params.lastFramePath && !params.firstFramePath) {
      throw new VideoGenError(
        'MiniMax requires a first frame when a last frame is given. Add firstFrame or remove lastFrame.',
        'minimax: last frame without first frame',
      );
    }
    if (params.firstFramePath && params.referenceImagePaths?.length) {
      throw new VideoGenError(
        'MiniMax supports either first/last frames OR reference images, not both in one call.',
        'minimax: mixed frame and references',
      );
    }

    const content: Record<string, unknown>[] = [{ type: 'text', text: params.prompt }];
    const pushImage = async (role: string, path: string) => {
      content.push({
        type: 'image_url',
        image_url: { url: await imageFileToDataUri(path, imageFormats, signal) },
        role,
      });
    };
    if (params.firstFramePath) await pushImage('first_frame', params.firstFramePath);
    if (params.lastFramePath) await pushImage('last_frame', params.lastFramePath);
    for (const path of params.referenceImagePaths ?? []) await pushImage('reference_image', path);

    const body: Record<string, unknown> = {
      model: remoteModelId,
      content,
      aigc_watermark: false,
    };
    if (params.resolution) body.resolution = params.resolution;
    if (params.durationSec != null) body.duration = params.durationSec;
    if (params.generateAudio != null) body.generate_audio = params.generateAudio;
    // A first frame forces ratio=adaptive server-side — sending one is ignored;
    // t2v requires a concrete ratio, reference-only takes it optionally.
    if (params.aspectRatio && !params.firstFramePath) body.ratio = params.aspectRatio;

    checkBeforeSubmit(signal);
    let res: Response;
    try {
      res = await fetchImpl(`${provider.baseUrl}/v2/video_generation`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${provider.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: signal ?? null,
      });
    } catch (error) {
      throw ambiguousSubmitError(error);
    }
    if (!res.ok) {
      const bodyText = await readErrorBodyText(res, 4096);
      if (res.status >= 500)
        throw ambiguousSubmitError(
          Object.assign(new Error(bodyText ?? ''), { status: res.status }),
        );
      throw httpStatusError('minimax', 'submit', res.status, bodyText);
    }

    let taskId: unknown;
    try {
      const json = (await readProviderJson(res)) as { task_id?: string };
      taskId = json.task_id;
    } catch (error) {
      throw ambiguousSubmitError(error);
    }
    return taskHandle(provider.style, taskId, requestFingerprint(remoteModelId, params));
  },

  async inspect(provider, handle, fetchImpl, signal): Promise<RemoteTaskStatus> {
    if (!provider.apiKey) {
      throw missingKeyError('minimax', provider.apiKeyPath);
    }

    let res: Response;
    try {
      res = await fetchImpl(
        `${provider.baseUrl}/v2/query/video_generation/${encodeURIComponent(handle.taskId)}`,
        {
          headers: { authorization: `Bearer ${provider.apiKey}` },
          signal: signal ?? null,
        },
      );
    } catch (error) {
      throw networkError('minimax', 'inspect', error);
    }
    if (!res.ok) await throwHttpStatusError(res, 'minimax', 'inspect');

    const json = (await readTaskStatusJson(res)) as { task?: MinimaxTask };
    if (!json.task || typeof json.task !== 'object') {
      throw new VideoGenError(
        'The provider returned a malformed task payload. Task id kept for support.',
        'minimax inspect: malformed payload',
      );
    }
    return mapTask(json.task, handle);
  },

  downloadTo,

  // cancel: no documented task-cancellation endpoint on the v2 API.
};

// MiniMax v2: https://platform.minimax.io/docs/api-reference/video-generation-v2-create
function h3(id: string, listOrder: number, resolutions: string[], minSeconds = 4): ProviderModel {
  return {
    id,
    aliases: id === 'MiniMax-H3' ? ['minimax-h3', 'h3'] : [id.toLowerCase()],
    listOrder,
    capabilities: {
      maxReferenceImages: 9,
      durations: [minSeconds, 15],
      resolutions,
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '768P',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  };
}

export const models = [
  h3('MiniMax-H3', 16, ['480P', '768P', '2K']),
  h3('MiniMax-H3-Highspeed', 22, ['480P', '768P']),
  h3('MiniMax-H3-Lite', 23, ['480P', '768P']),
  h3('MiniMax-H3-Max', 24, ['480P', '768P'], 5),
  h3('MiniMax-H3-Max-Turbo', 25, ['480P', '768P'], 5),
  h3('MiniMax-H3-MG', 26, ['768P', '2K']),
  h3('MiniMax-H3-NC', 27, ['480P', '768P']),
];
