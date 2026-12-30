import { throwHttpError } from '../errors.js';
import type {
  ImageProviderAdapter,
  ProviderModel,
  RawImageResult,
  ResolvedProvider,
} from '../types.js';
import { adapter as openaiAdapter, bearerHeaders } from './openai.js';

export const label = 'MartLLM';
export const baseUrl = 'https://api.martllm.com/v1';
export const api = 'openai';
export const envVar = 'MARTLLM_API_KEY';
export const listOrder = 6;
export const preserveCustomRoutes = true;

/**
 * MartLLM speaks the OpenAI Images API. Its default `url` answer is a
 * `/v1/media/artifacts/<job>/<n>` link that needs the API key, which the shared
 * downloader never sends, so every request asks for `b64_json` (MartLLM
 * converts whatever the model returned). An artifact link it still answers with
 * is read here with the key, and only from the provider's own origin.
 */
export const adapter: ImageProviderAdapter = {
  async generate(provider, remoteModelId, params, fetchImpl, signal, inputs) {
    const asB64: typeof fetch = (url, init) =>
      fetchImpl(url, init?.body == null ? init : { ...init, body: withB64(init.body) });
    const results = await openaiAdapter.generate(
      provider,
      remoteModelId,
      params,
      asB64,
      signal,
      inputs,
    );
    return Promise.all(results.map((result) => inline(result, provider, fetchImpl, signal)));
  },
};

function withB64(body: BodyInit): BodyInit {
  if (body instanceof FormData) {
    body.set('response_format', 'b64_json');
    return body;
  }
  if (typeof body === 'string') {
    return JSON.stringify({ ...JSON.parse(body), response_format: 'b64_json' });
  }
  return body;
}

async function inline(
  result: RawImageResult,
  provider: ResolvedProvider,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<RawImageResult> {
  if (result.data.kind !== 'url') return result;
  const origin = new URL(provider.baseUrl).origin;
  const link = new URL(result.data.url, origin);
  if (link.origin !== origin || !link.pathname.startsWith('/v1/media/artifacts/')) return result;
  const res = await fetchImpl(link.href, {
    headers: bearerHeaders(provider),
    signal: signal ?? null,
  });
  if (!res.ok) await throwHttpError(res, provider);
  const bytes = Buffer.from(await res.arrayBuffer()).toString('base64');
  return { ...result, data: { kind: 'base64', bytes } };
}

// https://martllm.com/docs/media: inline pictures under 10 MB, 40 MB per request.
// https://api.martllm.com/v1/models/<id>: size enum, n maximum, input_images maxItems.
/** MartLLM image models: id, documented sizes (none = no size knob), reference images. */
const MARTLLM_MODELS: [string, string[] | undefined, number][] = [
  // A request with pictures is made by google/nano-banana-3-edit (14 pictures).
  ['google/nano-banana-3', ['1024x1024', '1024x768', '768x1024', '1536x1024', '1024x1536'], 14],
  ['bytedance/seedream-5-0-flash', undefined, 10],
  ['qwen/qwen-image-2-1', undefined, 10],
  ['x-ai/grok-imagine-image-2-0', undefined, 5],
];

export const models: ProviderModel[] = MARTLLM_MODELS.map(
  ([id, sizes, maxReferenceImages]): ProviderModel => ({
    id: `martllm/${id}`,
    remoteId: id,
    capabilities: {
      ...(sizes && { sizes }),
      nMax: 10,
      maxReferenceImages,
      inputFormats: ['PNG', 'JPEG', 'WEBP'],
      inputMaxBytes: 10 * 1024 * 1024,
      inputDimAdvice: 'the whole request must stay under 40MB',
    },
  }),
);
