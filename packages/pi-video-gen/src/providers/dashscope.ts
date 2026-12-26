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
import { createModelLookup } from '../model-index.js';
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
  VideoModelCapabilities,
  VideoProviderAdapter,
} from '../types.js';

/**
 * Alibaba DashScope video generation (HappyHorse, Wan 3.0, and HappyWan).
 *
 *   POST {baseUrl}/api/v1/services/aigc/video-generation/video-synthesis
 *        (headers: X-DashScope-Async: enable)   → output.task_id
 *   GET  {baseUrl}/api/v1/tasks/{taskId}       → output.task_status / video_url
 *   POST {baseUrl}/api/v1/tasks/{taskId}/cancel (generic DashScope task API)
 *
 * HappyHorse family routing (Wan 3.0 and HappyWan keep their model id unchanged):
 *   no images            → {family}-t2v
 *   firstFramePath       → {family}-i2v   (exactly ONE first frame, ratio follows image)
 *   referenceImagePaths  → {family}-r2v   (1-9 reference images, prompt uses [Image N])
 * firstFrame + references together are NOT supported (i2v and r2v are distinct
 * modes); Wan 3.0 and HappyWan support last-frame interpolation and parameters.audio.
 *
 * Workspace note: the default baseUrl is the classic dashscope.aliyuncs.com,
 * which needs NO workspace id. New Bailian workspaces use a per-workspace
 * hostname — set providers.dashscope.baseUrl to
 * https://{workspaceId}.cn-beijing.maas.aliyuncs.com — and aggregators speaking
 * this wire format just point customProviders at themselves.
 *
 * Docs: https://help.aliyun.com/zh/model-studio/happyhorse-text-to-video-api-reference
 * (and the image-to-video / reference-to-video siblings)
 */

function ambiguousSubmitError(error?: unknown): AmbiguousSubmitError {
  return new AmbiguousSubmitError(
    'Task creation failed with an ambiguous result (network error or server 5xx). The provider MAY have created a paid task — check the DashScope console before retrying to avoid double billing.',
    'dashscope submit: ambiguous outcome',
    error,
  );
}

export const imageFormats = ['png', 'jpg', 'webp'] as const;
export const label = 'DashScope';
export const baseUrl = 'https://dashscope.aliyuncs.com';
export const trustMediaHost = true;

export const adapter: VideoProviderAdapter = {
  async submit(provider, remoteModelId, params, fetchImpl, signal): Promise<RemoteTaskHandle> {
    if (!provider.apiKey) {
      throw missingKeyError('dashscope', provider.apiKeyPath);
    }
    const canonicalId = findModel(remoteModelId)?.id ?? remoteModelId;
    const isHappyWan = /^happywan(?:-prime(?:-us)?)?$/i.test(canonicalId);
    const isUnifiedModel = isHappyWan || /^wan3\.0-video(?:-prime)?$/i.test(canonicalId);
    const host = URL.parse(provider.baseUrl)?.hostname?.toLowerCase().replace(/\.+$/, '');
    if (isHappyWan && host === 'dashscope.aliyuncs.com') {
      throw new VideoGenError(
        'HappyWan does not support the classic dashscope.aliyuncs.com endpoint. Configure a Bailian workspace baseUrl (e.g. https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com) in providers.dashscope.baseUrl or a dedicated customProviders entry.',
        'dashscope: happywan requires workspace baseUrl',
      );
    }
    if (params.lastFramePath && !isUnifiedModel) {
      throw new VideoGenError(
        'HappyHorse does not support last-frame interpolation. Remove lastFramePath.',
        'dashscope: last frame unsupported',
      );
    }
    if (params.lastFramePath && !params.firstFramePath) {
      throw new VideoGenError(
        'A last frame requires a first frame.',
        'dashscope: last frame without first frame',
      );
    }
    if (isHappyWan && params.referenceImagePaths?.length) {
      throw new VideoGenError(
        'HappyWan reference images are not supported by the current tool contract. Use firstFramePath/lastFramePath instead.',
        'dashscope: happywan reference images unsupported',
      );
    }
    if ((params.firstFramePath || params.lastFramePath) && params.referenceImagePaths?.length) {
      throw new VideoGenError(
        'Use either a first frame (and optional last frame) OR reference images, not both in one call.',
        'dashscope: mixed frame and references',
      );
    }

    // Model family routing: strip a trailing -t2v/-i2v/-r2v if the caller
    // passed one, then re-derive from the actual params.
    const family = remoteModelId.replace(/-(t2v|i2v|r2v)$/, '');
    const media: Record<string, unknown>[] = [];
    let model: string;
    if (params.referenceImagePaths?.length) {
      model = isUnifiedModel ? remoteModelId : `${family}-r2v`;
      for (const path of params.referenceImagePaths) {
        media.push({
          type: 'reference_image',
          url: await imageFileToDataUri(path, imageFormats, signal),
        });
      }
    } else if (params.firstFramePath) {
      model = isUnifiedModel ? remoteModelId : `${family}-i2v`;
      media.push({
        type: 'first_frame',
        url: await imageFileToDataUri(params.firstFramePath, imageFormats, signal),
      });
      if (params.lastFramePath)
        media.push({
          type: 'last_frame',
          url: await imageFileToDataUri(params.lastFramePath, imageFormats, signal),
        });
    } else {
      model = isUnifiedModel ? remoteModelId : `${family}-t2v`;
    }

    const parameters: Record<string, unknown> = { watermark: false };
    if (isUnifiedModel && params.generateAudio != null) parameters.audio = params.generateAudio;
    if (params.resolution) parameters.resolution = params.resolution;
    // i2v follows the frame's aspect ratio — ratio is rejected there.
    if (params.aspectRatio && (isUnifiedModel || model !== `${family}-i2v`))
      parameters.ratio = params.aspectRatio;
    if (params.durationSec != null) parameters.duration = params.durationSec;

    const body = {
      model,
      input: { prompt: params.prompt, ...(media.length > 0 ? { media } : {}) },
      parameters,
    };

    checkBeforeSubmit(signal);
    let res: Response;
    try {
      res = await fetchImpl(
        `${provider.baseUrl}/api/v1/services/aigc/video-generation/video-synthesis`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${provider.apiKey}`,
            'content-type': 'application/json',
            'x-dashscope-async': 'enable',
          },
          body: JSON.stringify(body),
          signal: signal ?? null,
        },
      );
    } catch (error) {
      throw ambiguousSubmitError(error);
    }
    if (!res.ok) {
      const bodyText = await readErrorBodyText(res, 4096);
      if (res.status >= 500)
        throw ambiguousSubmitError(
          Object.assign(new Error(bodyText ?? ''), { status: res.status }),
        );
      throw httpStatusError('dashscope', 'submit', res.status, bodyText);
    }

    let taskId: unknown;
    try {
      const json = (await readProviderJson(res)) as { output?: { task_id?: string } };
      taskId = json.output?.task_id;
    } catch (error) {
      throw ambiguousSubmitError(error);
    }
    return taskHandle(provider.style, taskId, requestFingerprint(remoteModelId, params));
  },

  async inspect(provider, handle, fetchImpl, signal): Promise<RemoteTaskStatus> {
    if (!provider.apiKey) {
      throw missingKeyError('dashscope', provider.apiKeyPath);
    }

    let res: Response;
    try {
      res = await fetchImpl(
        `${provider.baseUrl}/api/v1/tasks/${encodeURIComponent(handle.taskId)}`,
        {
          headers: { authorization: `Bearer ${provider.apiKey}` },
          signal: signal ?? null,
        },
      );
    } catch (error) {
      throw networkError('dashscope', 'inspect', error);
    }
    if (!res.ok) await throwHttpStatusError(res, 'dashscope', 'inspect');

    const json = (await readTaskStatusJson(res)) as {
      output?: { task_status?: string; video_url?: string; message?: string };
    };
    switch (json.output?.task_status) {
      case 'PENDING':
        return { phase: 'pending' };
      case 'RUNNING':
        return { phase: 'running' };
      case 'SUCCEEDED': {
        const videoUrl = json.output?.video_url;
        if (!videoUrl) {
          throw new VideoGenError(
            'The task succeeded but returned no video URL. Report this with the task id.',
            'dashscope inspect: succeeded without url',
          );
        }
        return { phase: 'succeeded', videoUrl };
      }
      case 'FAILED':
        return { phase: 'failed', message: json.output?.message ?? 'unknown provider error' };
      case 'CANCELED':
        return { phase: 'cancelled' };
      case 'UNKNOWN':
        throw RemoteTaskNotFoundError.unavailable(provider.style);
      default:
        throw new VideoGenError(
          `The provider returned an unknown task status. Task id kept for support: ${handle.taskId}.`,
          'dashscope inspect: unknown status',
        );
    }
  },

  downloadTo,

  /** Generic DashScope task cancellation: POST /api/v1/tasks/{id}/cancel. */
  async cancel(provider, handle, fetchImpl, signal): Promise<{ cancelled: boolean }> {
    if (!provider.apiKey) {
      throw missingKeyError('dashscope', provider.apiKeyPath);
    }
    let res: Response;
    try {
      res = await fetchImpl(
        `${provider.baseUrl}/api/v1/tasks/${encodeURIComponent(handle.taskId)}/cancel`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${provider.apiKey}` },
          signal: signal ?? null,
        },
      );
    } catch (error) {
      throw networkError('dashscope', 'cancel', error);
    }
    if (!res.ok) await throwHttpStatusError(res, 'dashscope', 'cancel');
    return { cancelled: true };
  },
};

const HAPPYWAN_CAPABILITIES: VideoModelCapabilities = {
  maxReferenceImages: 2,
  durations: [2, 45],
  resolutions: ['480P', '720P', '1080P'],
  aspectRatios: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
  nativeAudio: true,
  supportsFirstLastFrame: true,
};

export const models: ProviderModel[] = [
  {
    // https://help.aliyun.com/zh/model-studio/happyhorse-text-to-video-api-reference
    id: 'happyhorse-1.1',
    aliases: ['happyhorse-1.1'],
    listOrder: 8,
    capabilities: {
      maxReferenceImages: 9,
      durations: [3, 15],
      resolutions: ['480P', '720P', '1080P'],
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '4:5', '5:4', '9:21', '21:9'],
      nativeAudio: false,
      supportsFirstLastFrame: false,
    },
    defaultResolution: '1080P',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'happyhorse-1.0',
    aliases: ['happyhorse-1.0'],
    listOrder: 9,
    capabilities: {
      maxReferenceImages: 9,
      durations: [3, 15],
      resolutions: ['720P', '1080P'],
      aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '4:5', '5:4', '9:21', '21:9'],
      nativeAudio: false,
      supportsFirstLastFrame: false,
    },
    defaultResolution: '1080P',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'wan3.0-video',
    aliases: ['wan-3.0'],
    listOrder: 28,
    capabilities: {
      maxReferenceImages: 10,
      durations: [2, 30],
      resolutions: ['480P', '720P', '1080P'],
      aspectRatios: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '1080P',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'wan3.0-video-prime',
    aliases: ['wan-3.0-prime'],
    listOrder: 29,
    capabilities: {
      maxReferenceImages: 10,
      durations: [2, 30],
      resolutions: ['480P', '720P', '1080P'],
      aspectRatios: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '1080P',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  // Verified against help.aliyun.com/zh/model-studio/happywan-video-generation-api-reference (2026-12).
  ...(['happywan', 'happywan-prime', 'happywan-prime-us'] as const).map(
    (id): ProviderModel => ({
      id,
      aliases: [],
      listOrder: 30,
      preferCustomProvider: true,
      capabilities: HAPPYWAN_CAPABILITIES,
      defaultResolution: '1080P',
      defaultAspectRatio: '16:9',
      defaultDurationSec: 5,
    }),
  ),
];

const findModel = createModelLookup(models);
