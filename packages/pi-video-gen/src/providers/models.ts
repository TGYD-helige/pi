import type { BuiltInVideoModel, VideoModelCapabilities } from '../types.js';

const HAPPYWAN_CAPABILITIES: VideoModelCapabilities = {
  maxReferenceImages: 2,
  durations: [2, 45],
  resolutions: ['480P', '720P', '1080P'],
  aspectRatios: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
  nativeAudio: true,
  supportsFirstLastFrame: true,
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

/**
 * Built-in video model registry. Only models with a published request contract
 * belong here.
 *
 * Alias rule: every alias must carry the model's version/generation marker
 * (seedance-2.0, kling-v3-turbo, minimax-h3). A version-less vendor alias
 * (seedance, kling, minimax) becomes a trap the day the next generation
 * ships — it either keeps pointing at the old model or silently re-bills
 * users under a new one. Enforced by the registry test.
 *
 * Capability values reflect provider documentation as of 2026-11 and are
 * PENDING live verification (run /video-gen doctor + a small paid clip):
 * - Seedance 2.0: https://www.volcengine.com/docs/82379/1520757
 * - HappyHorse: https://help.aliyun.com/zh/model-studio/happyhorse-text-to-video-api-reference
 */
export const BUILT_IN_VIDEO_MODELS: BuiltInVideoModel[] = [
  {
    id: 'magi-2',
    aliases: [],
    provider: 'sand',
    capabilities: {
      maxReferenceImages: 10,
      maxReferenceVideos: 5,
      maxReferenceAudios: 5,
      durations: [4, 30],
      resolutions: ['1080p'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
      referenceAssetModalities: ['image', 'video', 'audio'],
    },
    defaultResolution: '1080p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    // Verified against BytePlus ModelArk model detail & pricing pages (2026-12-16):
    // 4-30s, 720p/1080p/4k (480p not supported), native audio, first/last frames.
    // Reference asset limits follow Seedance 2.5 pending BytePlus's 2.6 API parameter table;
    // API access is marked "coming soon" and uses BytePlus baseUrl (ark.ap-southeast.bytepluses.com/api/v3).
    id: 'dreamina-seedance-2-6-261215',
    aliases: ['seedance-2.6'],
    provider: 'ark',
    preferCustomProvider: true,
    capabilities: {
      maxReferenceImages: 30,
      maxReferenceVideos: 10,
      maxReferenceAudios: 10,
      durations: [4, 30],
      resolutions: ['720p', '1080p', '4k'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
      referenceAssetModalities: ['image', 'video', 'audio'],
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'dreamina-seedance-2-6-flash-261215',
    aliases: ['seedance-2.6-flash'],
    provider: 'ark',
    preferCustomProvider: true,
    capabilities: {
      maxReferenceImages: 10,
      maxReferenceVideos: 5,
      maxReferenceAudios: 5,
      durations: [4, 30],
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
      referenceAssetModalities: ['image', 'video', 'audio'],
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'doubao-seedance-2-5-flash-261115',
    aliases: ['seedance-2.5-flash'],
    provider: 'ark',
    capabilities: {
      maxReferenceImages: 10,
      maxReferenceVideos: 5,
      maxReferenceAudios: 5,
      durations: [4, 30],
      resolutions: ['480p', '720p'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
      referenceAssetModalities: ['image', 'video', 'audio'],
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'doubao-seedance-2-5-260628',
    aliases: ['seedance-2.5'],
    provider: 'ark',
    capabilities: {
      maxReferenceImages: 30,
      maxReferenceVideos: 10,
      maxReferenceAudios: 10,
      durations: [4, 30],
      resolutions: ['480p', '720p', '1080p', '4k'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
      referenceAssetModalities: ['image', 'video', 'audio'],
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'doubao-seedance-2-0-260128',
    aliases: ['seedance-2.0', 'seedance-2.0-std'],
    provider: 'ark',
    capabilities: {
      maxReferenceImages: 9,
      maxReferenceVideos: 3,
      maxReferenceAudios: 3,
      durations: [4, 15],
      resolutions: ['480p', '720p', '1080p', '4k'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
      referenceAssetModalities: ['image', 'video', 'audio'],
    },
    defaultResolution: '1080p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'doubao-seedance-2-0-fast-260128',
    aliases: ['seedance-2.0-fast'],
    provider: 'ark',
    capabilities: {
      maxReferenceImages: 9,
      maxReferenceVideos: 3,
      maxReferenceAudios: 3,
      durations: [4, 15],
      resolutions: ['480p', '720p'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
      referenceAssetModalities: ['image', 'video', 'audio'],
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'happyhorse-1.1',
    aliases: ['happyhorse-1.1'],
    provider: 'dashscope',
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
    provider: 'dashscope',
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
    // Verified against kling.ai/document-api (2026-12): 3-45s, 480p (Draft Mode)
    // or 1080p, always-on native audio (no settings.audio field), first/last frames.
    id: 'kling-4.5-preview',
    aliases: [],
    provider: 'kling',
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
    provider: 'kling',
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
    provider: 'kling',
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
    provider: 'kling',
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
    provider: 'kling',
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
  {
    // OpenRouter catalog (2026-11): 4/6/8 seconds; 720p/1080p/4K.
    // Live list: GET https://openrouter.ai/api/v1/videos/models
    id: 'google/veo-3.1',
    aliases: ['veo-3.1'],
    provider: 'openrouter',
    capabilities: {
      maxReferenceImages: 2,
      durations: [4, 8],
      durationValues: [4, 6, 8],
      resolutions: ['720p', '1080p', '4K'],
      aspectRatios: ['16:9', '9:16'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 8,
  },
  {
    // Per MiniMax v2 docs (2026-08): resolution 480P|768P|2K, duration 4-15s, ratio
    // 16:9|4:3|1:1|3:4|9:16|21:9 (t2v must be concrete — 'adaptive' is rejected),
    // first/last frame + ≤9 reference images and an audio toggle.
    // https://platform.minimax.io/docs/api-reference/video-generation-v2-create
    id: 'MiniMax-H3',
    aliases: ['minimax-h3', 'h3'],
    provider: 'minimax',
    capabilities: {
      maxReferenceImages: 9,
      durations: [4, 15],
      resolutions: ['480P', '768P', '2K'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '768P',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'doubao-seedance-2-0-mini-260615',
    aliases: ['seedance-2.0-mini'],
    provider: 'ark',
    capabilities: {
      maxReferenceImages: 9,
      maxReferenceVideos: 3,
      maxReferenceAudios: 3,
      durations: [4, 15],
      resolutions: ['480p', '720p'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
      referenceAssetModalities: ['image', 'video', 'audio'],
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    // OpenRouter catalog (2026-11): 4/6/8 seconds; 720p/1080p/4K.
    // Live list: GET https://openrouter.ai/api/v1/videos/models
    id: 'google/veo-3.1-fast',
    aliases: ['veo-3.1-fast'],
    provider: 'openrouter',
    capabilities: {
      maxReferenceImages: 2,
      durations: [4, 8],
      durationValues: [4, 6, 8],
      resolutions: ['720p', '1080p', '4K'],
      aspectRatios: ['16:9', '9:16'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 8,
  },
  {
    // OpenRouter catalog (2026-11): 4/6/8 seconds; 720p/1080p.
    // Live list: GET https://openrouter.ai/api/v1/videos/models
    id: 'google/veo-3.1-lite',
    aliases: ['veo-3.1-lite'],
    provider: 'openrouter',
    capabilities: {
      maxReferenceImages: 2,
      durations: [4, 8],
      durationValues: [4, 6, 8],
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 8,
  },
  {
    // OpenRouter video catalog, 2026-11.
    // Live list: GET https://openrouter.ai/api/v1/videos/models
    id: 'google/gemini-omni-1.1-flash',
    aliases: ['gemini-omni-1.1-flash'],
    provider: 'openrouter',
    capabilities: {
      maxReferenceImages: 2,
      durations: [3, 10],
      resolutions: ['360p', '720p', '1080p', '4K'],
      aspectRatios: ['16:9', '9:16'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 8,
  },
  {
    // OpenRouter video catalog, 2026-11.
    // Live list: GET https://openrouter.ai/api/v1/videos/models
    id: 'google/gemini-omni-1.2-flash',
    aliases: ['gemini-omni-1.2-flash'],
    provider: 'openrouter',
    capabilities: {
      maxReferenceImages: 2,
      durations: [3, 15],
      resolutions: ['360p', '720p', '1080p', '4K'],
      aspectRatios: ['16:9', '9:16'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '720p',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 8,
  },
  {
    id: 'MiniMax-H3-Highspeed',
    aliases: ['minimax-h3-highspeed'],
    provider: 'minimax',
    capabilities: {
      maxReferenceImages: 9,
      durations: [4, 15],
      resolutions: ['480P', '768P'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '768P',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'MiniMax-H3-Lite',
    aliases: ['minimax-h3-lite'],
    provider: 'minimax',
    capabilities: {
      maxReferenceImages: 9,
      durations: [4, 15],
      resolutions: ['480P', '768P'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '768P',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'MiniMax-H3-Max',
    aliases: ['minimax-h3-max'],
    provider: 'minimax',
    capabilities: {
      maxReferenceImages: 9,
      durations: [5, 15],
      resolutions: ['480P', '768P'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '768P',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'MiniMax-H3-Max-Turbo',
    aliases: ['minimax-h3-max-turbo'],
    provider: 'minimax',
    capabilities: {
      maxReferenceImages: 9,
      durations: [5, 15],
      resolutions: ['480P', '768P'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '768P',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'MiniMax-H3-MG',
    aliases: ['minimax-h3-mg'],
    provider: 'minimax',
    capabilities: {
      maxReferenceImages: 9,
      durations: [4, 15],
      resolutions: ['768P', '2K'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '768P',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'MiniMax-H3-NC',
    aliases: ['minimax-h3-nc'],
    provider: 'minimax',
    capabilities: {
      maxReferenceImages: 9,
      durations: [4, 15],
      resolutions: ['480P', '768P'],
      aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    },
    defaultResolution: '768P',
    defaultAspectRatio: '16:9',
    defaultDurationSec: 5,
  },
  {
    id: 'wan3.0-video',
    aliases: ['wan-3.0'],
    provider: 'dashscope',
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
    provider: 'dashscope',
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
    (id): BuiltInVideoModel => ({
      id,
      aliases: [],
      provider: 'dashscope',
      preferCustomProvider: true,
      capabilities: HAPPYWAN_CAPABILITIES,
      defaultResolution: '1080P',
      defaultAspectRatio: '16:9',
      defaultDurationSec: 5,
    }),
  ),
  // Per https://loopling.ai/v1/models (2026-12). The prefix keeps these ids apart from the vendors' own.
  ...LOOPLING_MODELS.map(
    ([id, durations, resolutions, frames, aspectRatios = LOOPLING_RATIOS]): BuiltInVideoModel => ({
      id: `loopling/${id}`,
      aliases: [],
      provider: 'loopling',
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
  ),
];

/** Resolve a model id or alias against the built-in registry. */
export function findBuiltInModel(idOrAlias: string): BuiltInVideoModel | undefined {
  const needle = idOrAlias.trim().toLowerCase();
  return BUILT_IN_VIDEO_MODELS.find(
    (m) => m.id.toLowerCase() === needle || m.aliases.some((a) => a.toLowerCase() === needle),
  );
}
