import { readErrorBodyText } from '@amaster.ai/pi-shared';
import {
  AmbiguousSubmitError,
  httpStatusError,
  missingKeyError,
  networkError,
  providerLabel,
  RemoteTaskNotFoundError,
  redactUrl,
  throwHttpStatusError,
  VideoGenError,
} from '../errors.js';
import { createModelLookup } from '../model-index.js';
import {
  checkBeforeSubmit,
  imageFileToDataUri,
  requestFingerprint,
  taskHandle,
} from '../request.js';
import { downloadFile, readProviderJson, readTaskStatusJson } from '../task.js';
import type {
  ProviderModel,
  RemoteTaskHandle,
  RemoteTaskStatus,
  VideoFileMeta,
  VideoProviderAdapter,
} from '../types.js';

/**
 * Volcengine Ark video generation (ByteDance Seedance series).
 *
 *   POST {baseUrl}/contents/generations/tasks         → { id }
 *   GET  {baseUrl}/contents/generations/tasks/{id}    → { status, content.video_url }
 *
 * Seedance 2.0 takes structured params (resolution/ratio/duration/
 * generate_audio/watermark) alongside the content array.
 * Local reference images and provider-managed image/video/audio assets ride
 * in the content array with their modality-specific URL field and role.
 *
 * Docs: https://www.volcengine.com/docs/82379/1520757
 *
 * Idempotency note (per design review): Ark's task-creation idempotency
 * support (client token / idempotency key / task-list lookup) is UNVERIFIED
 * until the M0 probe reports. So submit() never silently retries: 4xx fails
 * fast (the request won't become valid), and network/5xx failures raise an
 * AMBIGUOUS error that tells the user to check the console for a possibly
 * created paid task before retrying.
 */

function bearerHeaders(apiKey: string): Record<string, string> {
  return { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };
}

export { requestFingerprint as fingerprint };

/** Thrown when submit failed without a definitive server verdict (network/5xx). */
function ambiguousSubmitError(style: 'ark' | 'sand', error?: unknown): AmbiguousSubmitError {
  return new AmbiguousSubmitError(
    `Task creation failed with an ambiguous result (network error or server 5xx). The provider MAY have created a paid task — check the ${providerLabel(style)} console before retrying to avoid double billing.`,
    'ark submit: ambiguous outcome',
    error,
  );
}

function portraitPrivacyError(bodyText: string | undefined): VideoGenError | undefined {
  if (!bodyText) return undefined;
  let code: unknown;
  try {
    const json = JSON.parse(bodyText) as { error?: { code?: unknown }; code?: unknown };
    code = json.error?.code ?? json.code;
  } catch {
    code = bodyText.match(
      /"code"\s*:\s*"(Input(?:Image|Video)SensitiveContentDetected\.PrivacyInformation)"/,
    )?.[1];
  }
  if (
    code !== 'InputImageSensitiveContentDetected.PrivacyInformation' &&
    code !== 'InputVideoSensitiveContentDetected.PrivacyInformation'
  ) {
    return undefined;
  }
  return new VideoGenError(
    'Seedance rejected an ordinary reference containing a recognizable real person. Select a preset avatar or an Active authorized-person Asset ID in the current Volcengine account/project, then pass it through referenceAssets.',
    `ark submit: ${code}`,
    new Error(bodyText),
  );
}

export const imageFormats = ['png', 'jpg', 'webp'] as const;
export const label = 'Volcengine Ark';
export const baseUrl = 'https://ark.cn-beijing.volces.com/api/v3';
export const trustMediaHost = true;

export const adapter: VideoProviderAdapter = {
  async submit(provider, remoteModelId, params, fetchImpl, signal): Promise<RemoteTaskHandle> {
    const style = provider.style === 'sand' ? 'sand' : 'ark';
    if (!provider.apiKey) {
      throw missingKeyError(style, provider.apiKeyPath);
    }
    const canonicalId = findModel(remoteModelId)?.id ?? remoteModelId;
    const host = URL.parse(provider.baseUrl)?.hostname?.toLowerCase().replace(/\.+$/, '');
    if (/^dreamina-seedance-2-6-/i.test(canonicalId) && host?.endsWith('.volces.com')) {
      throw new VideoGenError(
        `${canonicalId} is a BytePlus ModelArk model and cannot be submitted to a Volcengine China (.volces.com) endpoint. Configure providers.ark.baseUrl to https://ark.ap-southeast.bytepluses.com/api/v3 or route it through a dedicated customProviders entry.`,
        'ark: dreamina-seedance-2-6 requires BytePlus endpoint',
      );
    }

    const content: Record<string, unknown>[] = [{ type: 'text', text: params.prompt }];
    if (params.firstFramePath) {
      content.push({
        type: 'image_url',
        image_url: { url: await imageFileToDataUri(params.firstFramePath, imageFormats, signal) },
        role: 'first_frame',
      });
    }
    if (params.lastFramePath) {
      content.push({
        type: 'image_url',
        image_url: { url: await imageFileToDataUri(params.lastFramePath, imageFormats, signal) },
        role: 'last_frame',
      });
    }
    for (const path of params.referenceImagePaths ?? []) {
      content.push({
        type: 'image_url',
        image_url: { url: await imageFileToDataUri(path, imageFormats, signal) },
        role: 'reference_image',
      });
    }
    for (const asset of params.referenceAssets ?? []) {
      if (asset.modality === 'image') {
        content.push({
          type: 'image_url',
          image_url: { url: `asset://${asset.assetId}` },
          role: 'reference_image',
        });
      } else if (asset.modality === 'video') {
        content.push({
          type: 'video_url',
          video_url: { url: `asset://${asset.assetId}` },
          role: 'reference_video',
        });
      } else {
        content.push({
          type: 'audio_url',
          audio_url: { url: `asset://${asset.assetId}` },
          role: 'reference_audio',
        });
      }
    }

    const body: Record<string, unknown> = {
      model: remoteModelId,
      content,
      ...(style === 'ark' ? { watermark: false } : {}),
    };
    if (params.resolution) body.resolution = params.resolution;
    if (/^doubao-seedance-2-5-/.test(canonicalId) && params.firstFramePath) {
      body.ratio = 'adaptive';
    } else if (params.aspectRatio) body.ratio = params.aspectRatio;
    if (params.durationSec != null) body.duration = params.durationSec;
    if (params.generateAudio != null) body.generate_audio = params.generateAudio;

    checkBeforeSubmit(signal);
    let res: Response;
    try {
      res = await fetchImpl(`${provider.baseUrl}/contents/generations/tasks`, {
        method: 'POST',
        ...(style === 'sand' ? { redirect: 'error' } : {}),
        headers: bearerHeaders(provider.apiKey),
        body: JSON.stringify(body),
        signal: signal ?? null,
      });
    } catch (error) {
      throw ambiguousSubmitError(style, error);
    }

    if (!res.ok) {
      const bodyText = await readErrorBodyText(res, 4096);
      if (res.status >= 500)
        throw ambiguousSubmitError(
          style,
          Object.assign(new Error(bodyText ?? ''), { status: res.status }),
        );
      if (style === 'ark' && res.status === 400) {
        const privacyError = portraitPrivacyError(bodyText);
        if (privacyError) throw privacyError;
      }
      throw httpStatusError(style, 'submit', res.status, bodyText);
    }

    let taskId: unknown;
    try {
      const json = (await readProviderJson(res)) as { id?: string };
      taskId = json.id;
    } catch (error) {
      // A body failure cannot tell us whether the paid task was created.
      throw ambiguousSubmitError(style, error);
    }
    return taskHandle(provider.style, taskId, requestFingerprint(remoteModelId, params));
  },

  async inspect(provider, handle, fetchImpl, signal): Promise<RemoteTaskStatus> {
    const style = provider.style === 'sand' ? 'sand' : 'ark';
    if (!provider.apiKey) {
      throw missingKeyError(style, provider.apiKeyPath);
    }

    let res: Response;
    try {
      res = await fetchImpl(
        `${provider.baseUrl}/contents/generations/tasks/${encodeURIComponent(handle.taskId)}`,
        {
          ...(style === 'sand' ? { redirect: 'error' } : {}),
          headers: { authorization: `Bearer ${provider.apiKey}` },
          signal: signal ?? null,
        },
      );
    } catch (error) {
      throw networkError(style, 'inspect', error);
    }
    if (!res.ok) await throwHttpStatusError(res, style, 'inspect');

    const json = (await readTaskStatusJson(res)) as {
      status?: string;
      content?: { video_url?: string };
      error?: { message?: string };
    };
    switch (json.status) {
      case 'queued':
        return { phase: 'pending' };
      case 'running':
        return { phase: 'running' };
      case 'succeeded': {
        const videoUrl = json.content?.video_url;
        if (!videoUrl) {
          throw new VideoGenError(
            'The task succeeded but returned no video URL. Report this with the task id.',
            'ark inspect: succeeded without url',
          );
        }
        return { phase: 'succeeded', videoUrl };
      }
      case 'canceled':
      case 'cancelled':
        return { phase: 'cancelled' };
      case 'expired':
        throw RemoteTaskNotFoundError.unavailable(style);
      case 'failed':
        return { phase: 'failed', message: json.error?.message ?? 'unknown provider error' };
      default:
        throw new VideoGenError(
          `The provider returned an unknown task status. Task id kept for support: ${handle.taskId}.`,
          'ark inspect: unknown status',
        );
    }
  },

  async downloadTo(
    provider,
    _handle,
    videoUrl,
    destPath,
    _fetchImpl,
    signal,
  ): Promise<VideoFileMeta> {
    try {
      return await downloadFile({
        url: videoUrl,
        destPath,
        provider,
        signal,
      });
    } catch (error) {
      if (error instanceof VideoGenError) throw error;
      throw new VideoGenError(
        `Downloading the video failed (${redactUrl(videoUrl)}). Retry the download with a fresh URL from the existing task.`,
        'ark download: failed',
      );
    }
  },

  // cancel: intentionally omitted — Ark task-cancellation support is unverified
  // until the M0 probe reports. Local stops are surfaced as `polling_stopped`.
};

// https://www.volcengine.com/docs/82379/1520757
const standardLimits = { images: 30, videos: 10, audio: 10, seconds: 30 };
const flashLimits = { images: 10, videos: 5, audio: 5, seconds: 30 };
const seedance20Limits = { images: 9, videos: 3, audio: 3, seconds: 15 };

function seedanceCapabilities(
  limits: typeof standardLimits,
  resolutions: string[],
): ProviderModel['capabilities'] {
  return {
    maxReferenceImages: limits.images,
    maxReferenceVideos: limits.videos,
    maxReferenceAudios: limits.audio,
    durations: [4, limits.seconds],
    resolutions,
    aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'],
    nativeAudio: true,
    supportsFirstLastFrame: true,
    referenceAssetModalities: ['image', 'video', 'audio'],
  };
}

export const models: ProviderModel[] = [
  {
    // Verified against BytePlus ModelArk model detail & pricing pages (2026-12-16):
    // 4-30s, 720p/1080p/4k (480p not supported), native audio, first/last frames.
    // Reference asset limits follow Seedance 2.5 pending BytePlus's 2.6 API parameter table;
    // API access is marked "coming soon" and uses BytePlus baseUrl (ark.ap-southeast.bytepluses.com/api/v3).
    id: 'dreamina-seedance-2-6-261215',
    aliases: ['seedance-2.6'],
    listOrder: 2,
    preferCustomProvider: true,
    capabilities: seedanceCapabilities(standardLimits, ['720p', '1080p', '4k']),
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'dreamina-seedance-2-6-flash-261215',
    aliases: ['seedance-2.6-flash'],
    listOrder: 3,
    preferCustomProvider: true,
    capabilities: seedanceCapabilities(flashLimits, ['720p', '1080p']),
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'doubao-seedance-2-5-flash-261115',
    aliases: ['seedance-2.5-flash'],
    listOrder: 4,
    capabilities: seedanceCapabilities(flashLimits, ['480p', '720p']),
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'doubao-seedance-2-5-260628',
    aliases: ['seedance-2.5'],
    listOrder: 5,
    capabilities: seedanceCapabilities(standardLimits, ['480p', '720p', '1080p', '4k']),
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'doubao-seedance-2-0-260128',
    aliases: ['seedance-2.0', 'seedance-2.0-std'],
    listOrder: 6,
    capabilities: seedanceCapabilities(seedance20Limits, ['480p', '720p', '1080p', '4k']),
    defaultResolution: '1080p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'doubao-seedance-2-0-fast-260128',
    aliases: ['seedance-2.0-fast'],
    listOrder: 7,
    capabilities: seedanceCapabilities(seedance20Limits, ['480p', '720p']),
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'doubao-seedance-2-0-mini-260615',
    aliases: ['seedance-2.0-mini'],
    listOrder: 17,
    capabilities: seedanceCapabilities(seedance20Limits, ['480p', '720p']),
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
];

const findModel = createModelLookup(models);
