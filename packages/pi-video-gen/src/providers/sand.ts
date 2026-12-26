import { VideoGenError } from '../errors.js';
import type { ProviderModel } from '../types.js';

export { adapter, imageFormats } from './ark.js';

export const label = 'Sand AI';
export const baseUrl = 'https://api.sand.ai/compatible/ark/api/v3';

export function validateBaseUrl(url: string, settingsPath: string): void {
  if (URL.parse(url)?.protocol !== 'https:') {
    throw new VideoGenError(
      `"${settingsPath}" must use HTTPS for Sand AI.`,
      'config: Sand AI requires HTTPS',
    );
  }
}

export const models: ProviderModel[] = [
  {
    id: 'magi-2',
    aliases: [],
    listOrder: 1,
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
];
