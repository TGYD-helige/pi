import { safeFetch } from '@amaster.ai/pi-shared';
import { cancelledError, ImageGenError } from './errors.js';
import { MAX_GENERATED_IMAGES, resolveImageInputs } from './image-input.js';
import type { GenerateImageParams, RawImageResult } from './types.js';

// Keep emitted declarations usable with Pi peers predating the image API.
type RegistryModel = { id: string; provider: string; api: string; input: readonly string[] };
type ImageBlock =
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'text'; text: string };
export interface ImageRegistry {
  findOfType(type: 'image', provider: string, id: string): RegistryModel | undefined;
  generateImages(
    model: RegistryModel,
    context: { input: ImageBlock[] },
    options: { signal: AbortSignal; size?: string; aspectRatio?: string },
  ): Promise<{
    stopReason: 'stop' | 'aborted' | 'error';
    errorMessage?: string;
    output: ImageBlock[];
  }>;
}
export type PiImageTarget = { model: RegistryModel; registry: ImageRegistry };

// An aborted provider can still be processing a billable request.
const draining = new WeakMap<ImageRegistry, Map<string, number>>();

export async function generatePiImages(
  { model, registry }: PiImageTarget,
  params: GenerateImageParams,
  cwd: string,
  signal?: AbortSignal,
): Promise<RawImageResult[]> {
  if (
    (params.n !== undefined && params.n !== 1) ||
    params.quality !== undefined ||
    params.imageSize !== undefined
  )
    throw new ImageGenError(
      'Pi image models accept size and aspectRatio, not quality, imageSize or multiple variants.',
      'unsupported Pi image parameters',
    );
  if (params.image?.length && !model.input.includes('image'))
    throw new ImageGenError(
      'The selected Pi image model does not accept reference images.',
      'unsupported Pi image input',
    );
  const deadline = AbortSignal.timeout(300_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  if (requestSignal.aborted) throw cancelledError('image generation');
  const inputs = await resolveImageInputs(
    params.image,
    cwd,
    safeFetch,
    requestSignal,
    params.imageSha256,
  );
  if (requestSignal.aborted) throw cancelledError('image generation');
  const route = JSON.stringify([model.provider, model.id]);
  if (draining.get(registry)?.has(route))
    throw new ImageGenError(
      'A cancelled request for this Pi image model is still pending. No new request was sent.',
      'Pi image request pending',
    );
  const request = registry.generateImages(
    model,
    {
      input: [
        { type: 'text', text: params.prompt },
        ...inputs.map(({ bytes, mimeType }) => ({
          type: 'image' as const,
          mimeType,
          data: Buffer.from(bytes).toString('base64'),
        })),
      ],
    },
    {
      signal: requestSignal,
      ...(params.size && { size: params.size }),
      ...(params.aspectRatio && { aspectRatio: params.aspectRatio }),
    },
  );
  let rejectAbort!: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const abort = () => {
    const routes = draining.get(registry) ?? new Map<string, number>();
    draining.set(registry, routes);
    routes.set(route, (routes.get(route) ?? 0) + 1);
    const clear = () => {
      const count = routes.get(route) ?? 0;
      if (count > 1) routes.set(route, count - 1);
      else routes.delete(route);
      if (!routes.size) draining.delete(registry);
    };
    void request.then(clear, clear);
    rejectAbort(
      deadline.aborted
        ? new ImageGenError(
            'Pi image generation timed out. The request outcome is unknown.',
            'Pi image deadline',
          )
        : cancelledError('image generation'),
    );
  };
  if (requestSignal.aborted) abort();
  else requestSignal.addEventListener('abort', abort, { once: true });
  const result = await Promise.race([stopped, request]).finally(() =>
    requestSignal.removeEventListener('abort', abort),
  );
  if (signal?.aborted || result.stopReason === 'aborted') throw cancelledError('image generation');
  if (result.stopReason === 'error')
    throw new ImageGenError(
      'Pi image generation failed.',
      'Pi image generation failed',
      new Error(result.errorMessage?.slice(0, 4096) || 'Unknown provider error'),
    );
  const images: RawImageResult[] = [];
  for (const block of result.output) {
    if (block.type === 'image') images.push({ data: { kind: 'base64', bytes: block.data } });
    if (images.length > MAX_GENERATED_IMAGES) break;
  }
  if (!images.length) throw new ImageGenError('Pi returned no images.', 'empty Pi image response');
  return images;
}
