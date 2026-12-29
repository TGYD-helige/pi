import { describeNetworkError, missingKeyError } from '../errors.js';
import { toDataUri } from '../image-input.js';
import type {
  GenerateImageParams,
  ImageProviderAdapter,
  ProviderModel,
  RawImageResult,
  ResolvedImageInput,
  ResolvedProvider,
} from '../types.js';
import { withDefaultPath } from '../url.js';
import { bearerHeaders, parseImagesResponse } from './openai.js';

/**
 * Volcengine Ark image generation (ByteDance Seedream series).
 *
 *   POST /api/v3/images/generations
 *
 * OpenAI-shaped request + response (model/prompt/n/size, data[].url|b64_json),
 * with one twist: reference images for image-to-image / multi-image conditioning
 * go into the same JSON body as `image: [<data-uri>, ...]` — NOT a multipart
 * /images/edits call. So we reuse openai's parser but build our own body.
 *
 * Docs: https://www.volcengine.com/docs/82379/1824121
 */
export const adapter: ImageProviderAdapter = {
  async generate(
    provider: ResolvedProvider,
    remoteModelId: string,
    params: GenerateImageParams,
    fetchImpl: typeof fetch,
    signal?: AbortSignal,
    inputs?: ResolvedImageInput[],
  ): Promise<RawImageResult[]> {
    if (!provider.apiKey) {
      throw missingKeyError(provider);
    }
    const base = withDefaultPath(provider.baseUrl, '/api/v3');
    const url = `${base}/images/generations`;
    const body: Record<string, unknown> = {
      model: remoteModelId,
      prompt: params.prompt,
      // Seedream's watermark switch defaults to true, stamping an "AI 生成"
      // badge in the corner — opt out explicitly.
      watermark: false,
    };
    if (params.size) body.size = params.size;
    // Seedream sizing is driven by `size` resolution tiers (1K/2K/4K), not an
    // OpenAI-style `quality` knob — forwarding `quality` here risks a 400, so we
    // intentionally drop it. See README provider table. The same applies to `n`:
    // the Seedream API has no count parameter (multi-image is the
    // sequential_image_generation mechanism, which we don't expose), so `n` is
    // neither offered in the schema nor forwarded on the wire.
    if (inputs && inputs.length > 0) {
      body.image = inputs.map((input) => toDataUri(input));
    }

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { ...bearerHeaders(provider), 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ?? null,
      });
    } catch (error) {
      throw describeNetworkError(error, provider);
    }
    return parseImagesResponse(res, url, provider);
  },
};

export const label = 'Volcengine Ark';
export const baseUrl = 'https://ark.cn-beijing.volces.com/api/v3';
export const api = 'ark';
export const envVar = 'ARK_API_KEY';
export const listOrder = 4;

const SEEDREAM_INPUT_FORMATS = ['JPEG', 'PNG', 'WEBP', 'BMP', 'TIFF', 'GIF', 'HEIC', 'HEIF'];
const SEEDREAM_DIM_ADVICE =
  'reference images: each dimension > 14 px, aspect ratio 1/16–16, total pixels ≤ 6000x6000';

export const models: ProviderModel[] = [
  // ByteDance Seedream via Volcengine Ark. `size` takes EITHER a tier token
  // (model-specific list) OR an explicit "<w>x<h>" pixel string — never mix
  // forms. The `seedream` alias points at the latest stable Seedream release.
  // Docs: https://www.volcengine.com/docs/82379/1824121
  //
  // Registry note (2026-08): the current docs list 5.0 pro as -260628 (the
  // older -260128 id no longer appears) and treat doubao-seedream-5-0-260128
  // and doubao-seedream-5-0-lite-260128 as the SAME model — hence the merged
  // entry below. The retired ids stay as aliases so existing configs resolve.
  // Keep the original gateway ID usable alongside the official Ark model ID.
  { id: 'seedream-5.5' },
  {
    id: 'doubao-seedream-5-5-261028',
    capabilities: {
      sizeRange: {
        separator: 'x',
        tiers: ['1K', '1.5K', '2K'],
        minArea: 921_600,
        maxArea: 4_624_220,
        minRatio: 1 / 16,
        maxRatio: 16,
      },
      nMax: 1,
      maxReferenceImages: 10,
      inputFormats: SEEDREAM_INPUT_FORMATS,
      inputMaxBytes: 30 * 1024 * 1024,
      inputDimAdvice: SEEDREAM_DIM_ADVICE,
    },
  },
  {
    id: 'doubao-seedream-5-0-pro-260628',
    aliases: ['seedream-5-pro', 'doubao-seedream-5-0-pro-260128'],
    capabilities: {
      // 5.0 pro accepts 1K/1.5K/2K tiers; pixel range 1280x720–2048x2048-class.
      sizeRange: {
        separator: 'x',
        tiers: ['1K', '1.5K', '2K'],
        minArea: 921_600,
        maxArea: 4_624_220,
        minRatio: 1 / 16,
        maxRatio: 16,
      },
      nMax: 1, // no count knob — sequential_image_generation is not exposed
      maxReferenceImages: 10,
      inputFormats: SEEDREAM_INPUT_FORMATS,
      inputMaxBytes: 30 * 1024 * 1024,
      inputDimAdvice: SEEDREAM_DIM_ADVICE,
    },
  },
  {
    id: 'doubao-seedream-5-0-flash-260915',
    aliases: ['seedream-5-flash'],
    capabilities: {
      // 5.0 flash accepts 1K/1.5K/2K tiers; pixel range 1280x720–2048x2048-class.
      sizeRange: {
        separator: 'x',
        tiers: ['1K', '1.5K', '2K'],
        minArea: 921_600,
        maxArea: 4_624_220,
        minRatio: 1 / 16,
        maxRatio: 16,
      },
      nMax: 1, // no count knob — sequential_image_generation is not exposed
      maxReferenceImages: 10,
      inputFormats: SEEDREAM_INPUT_FORMATS,
      inputMaxBytes: 30 * 1024 * 1024,
      inputDimAdvice: SEEDREAM_DIM_ADVICE,
    },
  },
  {
    id: 'doubao-seedream-5-0-260128',
    aliases: ['seedream-5', 'seedream', 'doubao-seedream-5-0-lite-260128', 'seedream-5-lite'],
    capabilities: {
      // 5.0 (lite): 2K floor — 1K pixel sizes fail with InvalidParameter.
      sizeRange: {
        separator: 'x',
        tiers: ['2K', '3K', '4K'],
        minArea: 3_686_400,
        maxArea: 16_777_216,
        minRatio: 1 / 16,
        maxRatio: 16,
      },
      nMax: 1,
      maxReferenceImages: 14,
      inputFormats: SEEDREAM_INPUT_FORMATS,
      inputMaxBytes: 30 * 1024 * 1024,
      inputDimAdvice: SEEDREAM_DIM_ADVICE,
    },
  },
  {
    id: 'doubao-seedream-4-5-251128',
    aliases: ['seedream-4-5'],
    capabilities: {
      sizeRange: {
        separator: 'x',
        tiers: ['2K', '4K'],
        minArea: 3_686_400,
        maxArea: 16_777_216,
        minRatio: 1 / 16,
        maxRatio: 16,
      },
      nMax: 1,
      maxReferenceImages: 14,
      inputFormats: SEEDREAM_INPUT_FORMATS,
      inputMaxBytes: 30 * 1024 * 1024,
      inputDimAdvice: SEEDREAM_DIM_ADVICE,
    },
  },
  {
    id: 'doubao-seedream-4-0-250828',
    aliases: ['seedream-4'],
    capabilities: {
      // 4.0 is the only Seedream that still accepts 1K-class pixel sizes.
      sizeRange: {
        separator: 'x',
        tiers: ['1K', '2K', '4K'],
        minArea: 921_600,
        maxArea: 16_777_216,
        minRatio: 1 / 16,
        maxRatio: 16,
      },
      nMax: 1,
      maxReferenceImages: 14,
      inputFormats: SEEDREAM_INPUT_FORMATS,
      inputMaxBytes: 30 * 1024 * 1024,
      inputDimAdvice: SEEDREAM_DIM_ADVICE,
    },
  },
];
