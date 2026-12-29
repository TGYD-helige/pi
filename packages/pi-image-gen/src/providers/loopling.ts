import type { ProviderModel } from '../types.js';

export { adapter } from './openai.js';

export const label = 'loopling';
export const baseUrl = 'https://loopling.ai/v1';
export const api = 'openai';
export const envVar = 'LOOPLING_API_KEY';
export const listOrder = 5;
export const preserveCustomRoutes = true;

// https://loopling.ai/developers/docs/images
/** loopling's image models: id, size tiers, pixels and width/height ratio from–to, reference images. */
const LOOPLING_MODELS: [string, string[], [number, number], [number, number], number][] = [
  ['nano-banana-3', ['1K', '2K'], [1_048_576, 4_194_304], [1 / 8, 8], 14],
  ['seedream-5.5', ['1.5K', '2K', '3K'], [2_073_600, 8_294_400], [9 / 16, 21 / 9], 10],
  ['seedream-5.0-pro', ['1.5K', '2K'], [2_073_600, 4_194_304], [9 / 21, 21 / 9], 10],
  ['seedream-5.0-flash', ['1.5K', '2K'], [2_073_600, 4_194_304], [9 / 16, 21 / 9], 10],
  ['seedream-5.0-lite', ['2K', '4K'], [3_686_400, 16_777_216], [9 / 16, 21 / 9], 6],
  ['seedream-4.5', ['2K', '4K'], [3_686_400, 16_777_216], [9 / 16, 21 / 9], 6],
];

export const models: ProviderModel[] = LOOPLING_MODELS.map(
  ([id, tiers, [minArea, maxArea], [minRatio, maxRatio], maxReferenceImages]): ProviderModel => ({
    id: `loopling/${id}`,
    remoteId: id,
    capabilities: {
      sizeRange: { separator: 'x', tiers, minArea, maxArea, minRatio, maxRatio },
      nMax: 4, // Suggested count for the combined base64 response budget.
      maxReferenceImages,
      inputFormats: ['PNG', 'JPEG', 'WEBP'],
      inputMaxBytes: 20 * 1024 * 1024,
      inputDimAdvice: 'reference images may be at most 24MB together',
    },
  }),
);
