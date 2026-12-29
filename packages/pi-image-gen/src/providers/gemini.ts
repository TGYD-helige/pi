import {
  describeNetworkError,
  ImageGenError,
  missingKeyError,
  providerLogLabel,
  readBodyText,
  throwHttpError,
} from '../errors.js';
import { MAX_GENERATED_IMAGES } from '../image-input.js';
import type {
  GenerateImageParams,
  ImageProviderAdapter,
  ProviderModel,
  RawImageResult,
  ResolvedImageInput,
  ResolvedProvider,
} from '../types.js';
import { withDefaultPath } from '../url.js';

/**
 * Google Generative Language API for `gemini-2.5-flash-image` (Nano Banana)
 * and successors.
 *   POST {baseUrl}/models/{model}:generateContent
 *   Header: x-goog-api-key
 * Response: candidates[].content.parts[].inline_data (base64).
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
    const base = withDefaultPath(provider.baseUrl, '/v1beta');
    const url = `${base}/models/${encodeURIComponent(remoteModelId)}:generateContent`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-goog-api-key': provider.apiKey,
    };
    if (provider.headers) Object.assign(headers, provider.headers);

    const n = params.n ?? 1;
    // Per https://ai.google.dev/gemini-api/docs/image-generation REST examples,
    // request body uses snake_case (`inline_data`, `mime_type`). Google accepts
    // both; we stay aligned with the docs.
    const userParts: Array<
      { text: string } | { inline_data: { mime_type: string; data: string } }
    > = [];
    for (const input of inputs ?? []) {
      userParts.push({
        inline_data: {
          mime_type: input.mimeType,
          data: Buffer.from(input.bytes).toString('base64'),
        },
      });
    }
    userParts.push({ text: params.prompt });
    // Gemini image models have no pixel-size knob — output shape is driven by
    // imageConfig { aspectRatio, imageSize } (uppercase "K" tiers).
    const imageConfig: Record<string, string> = {};
    if (params.aspectRatio) imageConfig.aspectRatio = params.aspectRatio;
    if (params.imageSize) imageConfig.imageSize = params.imageSize;
    const body = {
      contents: [{ role: 'user', parts: userParts }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        candidateCount: n,
        ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
      },
    };

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: signal ?? null,
      });
    } catch (error) {
      throw describeNetworkError(error, provider);
    }
    // Status first (body-free), then read: a broken/cancelled body is classified
    // as a network failure rather than swallowed and misreported as invalid JSON.
    if (!res.ok) {
      await throwHttpError(res, provider);
    }
    const text = await readBodyText(res, provider);
    let json: {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: { mimeType?: string; data?: string };
            inline_data?: { mime_type?: string; data?: string };
          }>;
        };
      }>;
    };
    try {
      json = JSON.parse(text);
    } catch {
      // The parse error message echoes response bytes, so it's dropped entirely.
      const detail = `${provider.name} returned invalid JSON.`;
      throw new ImageGenError(detail, `${providerLogLabel(provider)} returned invalid JSON`);
    }

    const out: RawImageResult[] = [];
    for (const candidate of json.candidates ?? []) {
      for (const part of candidate.content?.parts ?? []) {
        // Google's REST API returns camelCase `inlineData`; the gRPC/proto form
        // is `inline_data`. Accept both — different gateways may pass either.
        const inline = part.inlineData ?? part.inline_data;
        const data = inline?.data;
        if (data) {
          if (out.length >= MAX_GENERATED_IMAGES) {
            throw new ImageGenError(
              `Provider returned too many images (maximum ${MAX_GENERATED_IMAGES}).`,
              `${providerLogLabel(provider)} returned too many images`,
            );
          }
          out.push({
            data: {
              kind: 'base64',
              bytes: data,
            },
          });
        }
      }
    }
    if (out.length === 0) {
      const detail = `${provider.name} returned no image data — the model may have refused to generate. Tell the user to rephrase the prompt or try a different model.`;
      throw new ImageGenError(detail, `${providerLogLabel(provider)} returned no image data`);
    }
    return out;
  },
};

export const label = 'Google Gemini';
export const baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
export const api = 'gemini';
export const envVar = 'GEMINI_API_KEY';
export const listOrder = 1;

const GEMINI_INPUT_FORMATS = ['PNG', 'JPEG', 'WEBP', 'HEIC', 'HEIF'];
// Gemini aspect-ratio vocabularies per https://ai.google.dev/gemini-api/docs/image-generation
// (2026-09): the classic 10, and the 3.1 set adding extreme ratios.
const GEMINI_ASPECTS_10 = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
const GEMINI_ASPECTS_14 = [
  '1:1',
  '1:4',
  '1:8',
  '2:3',
  '3:2',
  '3:4',
  '4:1',
  '4:3',
  '4:5',
  '5:4',
  '8:1',
  '9:16',
  '16:9',
  '21:9',
];

const GEMINI_BASE_CAPABILITIES = {
  nMax: 8,
  maxReferenceImages: 14,
  inputFormats: GEMINI_INPUT_FORMATS,
  inputMaxBytes: 100 * 1024 * 1024,
};

export const models: ProviderModel[] = [
  // Google Gemini "Nano Banana" image generation. Gemini has no pixel-size
  // knob — output shape is aspectRatio + imageSize tier (uppercase "K").
  // Per https://ai.google.dev/gemini-api/docs/image-generation:
  //   Nano Banana 3        → gemini-nano-banana-3
  //   Nano Banana Pro      → gemini-3-pro-image
  //   Nano Banana 2.1      → gemini-nano-banana-2.1
  //   Nano Banana 2        → gemini-3.1-flash-image
  //   Nano Banana 2 Lite   → gemini-3.1-flash-lite-image
  //   Nano Banana          → gemini-2.5-flash-image (shutdown date:
  //     2027-03-15; retained for compatible gateways)
  // Input formats PNG/JPEG/WEBP/HEIC/HEIF; inline requests cap at 100MB total
  // (raised from 20MB in 2026-01).
  {
    id: 'gemini-nano-banana-3',
    aliases: ['nano-banana-3'],
    capabilities: {
      ...GEMINI_BASE_CAPABILITIES,
      aspectRatios: GEMINI_ASPECTS_14,
      imageSizes: ['1K', '2K', '4K', '8K'],
    },
  },
  {
    id: 'gemini-3-pro-image',
    aliases: ['nano-banana-pro'],
    capabilities: {
      ...GEMINI_BASE_CAPABILITIES,
      aspectRatios: GEMINI_ASPECTS_10,
      imageSizes: ['1K', '2K', '4K'],
    },
  },
  {
    id: 'gemini-nano-banana-2.1',
    aliases: ['nano-banana-2.1'],
    capabilities: {
      ...GEMINI_BASE_CAPABILITIES,
      aspectRatios: GEMINI_ASPECTS_14,
      imageSizes: ['1K', '2K', '4K'],
    },
  },
  {
    id: 'gemini-3.1-flash-image',
    aliases: ['nano-banana-2'],
    capabilities: {
      ...GEMINI_BASE_CAPABILITIES,
      aspectRatios: GEMINI_ASPECTS_14,
      // The only Nano Banana model with a sub-1K tier: "512px" (aka 0.5K).
      imageSizes: ['512px', '1K', '2K', '4K'],
    },
  },
  {
    id: 'gemini-3.1-flash-lite-image',
    aliases: ['nano-banana-2-lite'],
    capabilities: {
      ...GEMINI_BASE_CAPABILITIES,
      // Lite does not support the extreme 1:4/4:1/1:8/8:1 ratios.
      aspectRatios: GEMINI_ASPECTS_10,
      imageSizes: ['1K'], // fixed at 1K — the schema hides imageSize entirely
    },
  },
  {
    id: 'gemini-2.5-flash-image',
    aliases: ['nano-banana'],
    capabilities: {
      ...GEMINI_BASE_CAPABILITIES,
      // No imageSize knob — fixed 1024px output. Works best with ≤ 3 inputs.
      aspectRatios: GEMINI_ASPECTS_10,
      maxReferenceImages: 3,
    },
  },
];
