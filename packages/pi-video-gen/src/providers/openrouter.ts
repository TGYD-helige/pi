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
 * OpenRouter video generation (google/veo-3.1 and friends).
 *
 *   POST {baseUrl}/videos        → 202 { id, generation_id, polling_url, status }
 *   GET  {baseUrl}/videos/{id}   → { status, unsigned_urls[], error }
 *   GET  {unsigned_urls[0]}      → the mp4 itself
 *
 * Verified against the official docs (openrouter.ai/docs, 2026-07):
 * - Frames ride in `frame_images` with `frame_type: first_frame|last_frame`;
 *   extra references go in `input_references` (image/audio/video urls).
 * - `generate_audio` toggles native audio (default false upstream — we send it
 *   explicitly from the caller's capability decision).
 * - Status enum: pending | in_progress | completed | failed | cancelled |
 *   expired. completed ⇒ download from `unsigned_urls` immediately.
 * - No client idempotency key is documented, so ambiguous submit failures get
 *   the "check the console before retrying" treatment (same as Ark/DashScope).
 */

function ambiguousSubmitError(error?: unknown): AmbiguousSubmitError {
  return new AmbiguousSubmitError(
    'Task creation failed with an ambiguous result (network error or server 5xx). The provider MAY have created a paid task — check OpenRouter activity before retrying to avoid double billing.',
    'openrouter submit: ambiguous outcome',
    error,
  );
}

export const imageFormats = ['png', 'jpg', 'webp'] as const;
export const label = 'OpenRouter';
export const baseUrl = 'https://openrouter.ai/api/v1';
export const trustMediaHost = true;

export const adapter: VideoProviderAdapter = {
  async submit(provider, remoteModelId, params, fetchImpl, signal): Promise<RemoteTaskHandle> {
    if (!provider.apiKey) {
      throw missingKeyError('openrouter', provider.apiKeyPath);
    }

    const body: Record<string, unknown> = { model: remoteModelId, prompt: params.prompt };
    if (params.durationSec != null) body.duration = params.durationSec;
    if (params.resolution) body.resolution = params.resolution;
    if (params.aspectRatio) body.aspect_ratio = params.aspectRatio;
    if (params.generateAudio != null) body.generate_audio = params.generateAudio;

    const frameImages: Record<string, unknown>[] = [];
    if (params.firstFramePath) {
      frameImages.push({
        type: 'image_url',
        image_url: { url: await imageFileToDataUri(params.firstFramePath, imageFormats, signal) },
        frame_type: 'first_frame',
      });
    }
    if (params.lastFramePath) {
      frameImages.push({
        type: 'image_url',
        image_url: { url: await imageFileToDataUri(params.lastFramePath, imageFormats, signal) },
        frame_type: 'last_frame',
      });
    }
    if (frameImages.length > 0) body.frame_images = frameImages;

    if (params.referenceImagePaths?.length) {
      body.input_references = await Promise.all(
        params.referenceImagePaths.map(async (path) => ({
          type: 'image_url',
          image_url: { url: await imageFileToDataUri(path, imageFormats, signal) },
        })),
      );
    }

    checkBeforeSubmit(signal);
    let res: Response;
    try {
      res = await fetchImpl(`${provider.baseUrl}/videos`, {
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
      throw httpStatusError('openrouter', 'submit', res.status, bodyText);
    }

    let taskId: unknown;
    try {
      const json = (await readProviderJson(res)) as { id?: string };
      taskId = json.id;
    } catch (error) {
      throw ambiguousSubmitError(error);
    }
    return taskHandle(provider.style, taskId, requestFingerprint(remoteModelId, params));
  },

  async inspect(provider, handle, fetchImpl, signal): Promise<RemoteTaskStatus> {
    if (!provider.apiKey) {
      throw missingKeyError('openrouter', provider.apiKeyPath);
    }

    let res: Response;
    try {
      res = await fetchImpl(`${provider.baseUrl}/videos/${encodeURIComponent(handle.taskId)}`, {
        headers: { authorization: `Bearer ${provider.apiKey}` },
        signal: signal ?? null,
      });
    } catch (error) {
      throw networkError('openrouter', 'inspect', error);
    }
    if (!res.ok) await throwHttpStatusError(res, 'openrouter', 'inspect');

    const json = (await readTaskStatusJson(res)) as {
      status?: string;
      unsigned_urls?: string[];
      error?: string | { message?: string };
    };
    switch (json.status) {
      case 'pending':
        return { phase: 'pending' };
      case 'in_progress':
        return { phase: 'running' };
      case 'completed': {
        const videoUrl = json.unsigned_urls?.[0];
        if (!videoUrl) {
          throw new VideoGenError(
            'The task completed but returned no video URL. Report this with the task id.',
            'openrouter inspect: completed without url',
          );
        }
        return { phase: 'succeeded', videoUrl };
      }
      case 'canceled':
      case 'cancelled':
        return { phase: 'cancelled' };
      case 'expired':
        throw RemoteTaskNotFoundError.unavailable(provider.style);
      case 'failed': {
        const message =
          typeof json.error === 'string'
            ? json.error
            : (json.error?.message ?? `task ${json.status}`);
        return { phase: 'failed', message };
      }
      default:
        throw new VideoGenError(
          `The provider returned an unknown task status. Task id kept for support: ${handle.taskId}.`,
          'openrouter inspect: unknown status',
        );
    }
  },

  downloadTo,

  // cancel: not covered by the submitted docs; local stops are polling_stopped.
};

// OpenRouter video catalog (2026-11): GET https://openrouter.ai/api/v1/videos/models
function googleVideo(
  name: string,
  listOrder: number,
  resolutions: string[],
  durations: [number, number],
  durationValues?: number[],
): ProviderModel {
  return {
    id: `google/${name}`,
    aliases: [name],
    listOrder,
    capabilities: {
      maxReferenceImages: 2,
      durations,
      ...(durationValues ? { durationValues } : {}),
      resolutions,
      aspectRatios: ['16:9', '9:16'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 8,
  };
}

export const models = [
  googleVideo('veo-3.1', 15, ['720p', '1080p', '4K'], [4, 8], [4, 6, 8]),
  googleVideo('veo-3.1-fast', 18, ['720p', '1080p', '4K'], [4, 8], [4, 6, 8]),
  googleVideo('veo-3.1-lite', 19, ['720p', '1080p'], [4, 8], [4, 6, 8]),
  googleVideo('gemini-omni-1.1-flash', 20, ['360p', '720p', '1080p', '4K'], [3, 10]),
  googleVideo('gemini-omni-1.2-flash', 21, ['360p', '720p', '1080p', '4K'], [3, 15]),
];
