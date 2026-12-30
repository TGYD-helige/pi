import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveModel } from '../config.js';
import { buildImageToolParameters, resolveImageToolCapabilities } from '../feature.js';
import { generateImage } from '../generate.js';
import { findBuiltInModel } from '../models.js';

const { safeFetchMock } = vi.hoisted(() => ({ safeFetchMock: vi.fn() }));

vi.mock('@amaster.ai/pi-shared', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  safeFetch: safeFetchMock,
}));

const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000005000115c46f250000000049454e44ae426082',
  'hex',
);

const settings = { defaultModel: 'martllm/google/nano-banana-3' };
const ARTIFACT =
  'https://api.martllm.com/v1/media/artifacts/0b9f6c1e-5d3a-4c1b-9d57-2f1f4f0f7a10/0';

function imagesResponse(data: Array<{ b64_json?: string; url?: string }>): Response {
  return Response.json({ created: 1798259758, data });
}

describe('MartLLM provider (OpenAI Images API)', () => {
  let cwd = '';

  beforeEach(() => {
    safeFetchMock.mockReset();
    cwd = mkdtempSync(join(tmpdir(), 'pi-image-gen-martllm-'));
    vi.stubEnv('MARTLLM_API_KEY', 'mart_test');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('keeps an existing customProviders.martllm route ahead of the built-in', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      imagesResponse([{ b64_json: PNG_BYTES.toString('base64') }]),
    );
    await generateImage(
      { prompt: 'boat' },
      {
        cwd,
        fetchImpl,
        settings: {
          defaultModel: 'martllm/google/nano-banana-3',
          customProviders: {
            martllm: {
              api: 'openai',
              baseUrl: 'https://custom.example/v1',
              apiKey: 'custom',
              models: [{ id: 'other' }],
            },
          },
        },
      },
    );
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://custom.example/v1/images/generations');
    expect(init?.headers).toMatchObject({ authorization: 'Bearer custom' });
  });

  it('text-to-image asks for b64_json and saves every returned image', async () => {
    const b64 = PNG_BYTES.toString('base64');
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      imagesResponse([{ b64_json: b64 }, { b64_json: b64 }]),
    );
    const result = await generateImage(
      { prompt: 'a paper boat', size: '1536x1024', n: 2, filename: 'boat' },
      { cwd, settings, fetchImpl },
    );

    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://api.martllm.com/v1/images/generations');
    expect(init?.headers).toMatchObject({ authorization: 'Bearer mart_test' });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'google/nano-banana-3',
      prompt: 'a paper boat',
      n: 2,
      size: '1536x1024',
      response_format: 'b64_json',
    });
    expect(result.provider).toBe('martllm');
    expect(result.images).toHaveLength(2);
    for (const image of result.images) expect(readFileSync(image.path)).toEqual(PNG_BYTES);
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { defaultModel: 'martllm/qwen/qwen-image-2-1' },
    {
      defaultModel: 'custom-image',
      customProviders: {
        gateway: {
          api: 'openai' as const,
          baseUrl: 'https://custom.example/v1',
          apiKey: 'custom',
          models: [{ id: 'custom-image', capabilities: { sizes: [] } }],
        },
      },
    },
  ])('omits size for $defaultModel in generations and edits', async (config) => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      imagesResponse([{ b64_json: PNG_BYTES.toString('base64') }]),
    );
    await generateImage(
      { prompt: 'a paper boat', size: '1024x1024' },
      { cwd, settings: config, fetchImpl },
    );
    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body));
    expect(body).not.toHaveProperty('size');
    const model = config.defaultModel.replace(/^martllm\//, '');
    expect(body.model).toBe(model);

    const ref = join(cwd, 'ref.png');
    writeFileSync(ref, PNG_BYTES);
    await generateImage(
      { prompt: 'make the boat red', image: [ref], size: '1024x1024' },
      { cwd, settings: config, fetchImpl },
    );
    const form = fetchImpl.mock.calls[1]![1]?.body as FormData;
    expect(form.get('model')).toBe(model);
    expect(form.has('size')).toBe(false);
    expect(
      buildImageToolParameters(resolveImageToolCapabilities(config)).properties,
    ).not.toHaveProperty('size');
  });

  it.each([
    { sizes: ['1024x1024'] },
    { sizeRange: { separator: 'x' as const, minArea: 1, maxArea: 4194304 } },
  ])('honors explicit custom sizing over an inherited empty list (%j)', async (capabilities) => {
    const id = 'martllm/qwen/qwen-image-2-1';
    const custom = {
      defaultModel: id,
      customProviders: {
        martllm: {
          api: 'openai' as const,
          baseUrl: 'https://custom.example/v1',
          apiKey: 'custom',
          models: [{ id, capabilities }],
        },
      },
    };
    const schema = buildImageToolParameters(resolveImageToolCapabilities(custom));
    expect(schema.properties).toHaveProperty('size');
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      imagesResponse([{ b64_json: PNG_BYTES.toString('base64') }]),
    );
    await generateImage(
      { prompt: 'boat', size: '1024x1024' },
      { cwd, settings: custom, fetchImpl },
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body)).size).toBe('1024x1024');
  });

  it('hides size from the tool schema for a model with no documented sizes', () => {
    const props = (id: string) =>
      buildImageToolParameters({
        api: 'openai',
        quality: null,
        model: findBuiltInModel(`martllm/${id}`)?.capabilities ?? null,
      }).properties;
    for (const id of [
      'qwen/qwen-image-2-1',
      'bytedance/seedream-5-0-flash',
      'x-ai/grok-imagine-image-2-0',
    ]) {
      expect(props(id), id).not.toHaveProperty('size');
    }
    expect(props('google/nano-banana-3')).toHaveProperty('size');
  });

  it.each([
    [1, 'image'],
    [3, 'image[]'],
  ])('image-to-image posts %i reference image(s) to /images/edits as %s', async (count, field) => {
    const image = Array.from({ length: count }, (_, i) => join(cwd, `ref-${i}.png`));
    for (const path of image) writeFileSync(path, PNG_BYTES);
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      imagesResponse([{ b64_json: PNG_BYTES.toString('base64') }]),
    );
    const result = await generateImage(
      { prompt: 'make the boat red', image },
      { cwd, settings, fetchImpl },
    );

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://api.martllm.com/v1/images/edits');
    const form = init?.body as FormData;
    expect(form.get('model')).toBe('google/nano-banana-3');
    expect(form.get('response_format')).toBe('b64_json');
    expect(form.getAll(field)).toHaveLength(count);
    expect(readFileSync(result.images[0]!.path)).toEqual(PNG_BYTES);
  });

  it('reads a MartLLM artifact link with the key instead of the keyless downloader', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) =>
      String(url) === ARTIFACT
        ? new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } })
        : imagesResponse([{ url: ARTIFACT }]),
    );
    const result = await generateImage({ prompt: 'a paper boat' }, { cwd, settings, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[1]!;
    expect(url).toBe(ARTIFACT);
    expect(init?.headers).toMatchObject({ authorization: 'Bearer mart_test' });
    expect(init?.redirect).toBe('error');
    expect(readFileSync(result.images[0]!.path)).toEqual(PNG_BYTES);
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it('refuses a redirected artifact link instead of following it', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url) !== ARTIFACT) return imagesResponse([{ url: ARTIFACT }]);
      // fetch with redirect: 'error' rejects on a 3xx, as Node's undici does.
      if (init?.redirect === 'error') throw new TypeError('fetch failed');
      return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } });
    });
    await expect(
      generateImage({ prompt: 'a paper boat' }, { cwd, settings, fetchImpl }),
    ).rejects.toThrow(/generated image/i);
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it('sends the key to no other host: a foreign link goes to the shared downloader', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      imagesResponse([{ url: 'https://files.example/image.png' }]),
    );
    safeFetchMock.mockImplementation(
      async () =>
        new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }),
    );
    await generateImage({ prompt: 'a paper boat' }, { cwd, settings, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(safeFetchMock).toHaveBeenCalledOnce();
  });

  it('keeps the reason of an HTTP error on a finished picture', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) =>
      String(url) === ARTIFACT
        ? Response.json(
            { error: { code: 'invalid_api_key', message: 'Invalid API key.' } },
            { status: 401 },
          )
        : imagesResponse([{ url: ARTIFACT }]),
    );
    await expect(
      generateImage({ prompt: 'a paper boat' }, { cwd, settings, fetchImpl }),
    ).rejects.toThrow('MartLLM rejected the API key (HTTP 401)');
  });

  it('names the failed download when an artifact body breaks after the headers', async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('socket hang up'));
      },
    });
    const fetchImpl = vi.fn<typeof fetch>(async (url) =>
      String(url) === ARTIFACT ? new Response(broken) : imagesResponse([{ url: ARTIFACT }]),
    );
    await expect(
      generateImage({ prompt: 'a paper boat' }, { cwd, settings, fetchImpl }),
    ).rejects.toThrow(/download(ing)? generated image/i);
  });

  it('cancels outstanding artifact downloads when another download fails', async () => {
    const second = ARTIFACT.replace(/0$/, '1');
    let pending: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url) === ARTIFACT) return new Response(null, { status: 500 });
      if (String(url) === second) {
        pending = init?.signal;
        return new Promise<Response>((_, reject) => {
          pending?.addEventListener('abort', () => reject(pending?.reason), { once: true });
        });
      }
      return imagesResponse([{ url: ARTIFACT }, { url: second }]);
    });
    await expect(
      generateImage({ prompt: 'boat', n: 2 }, { cwd, settings, fetchImpl }),
    ).rejects.toThrow(/500/);
    expect(pending?.aborted).toBe(true);
  });

  it('names MARTLLM_API_KEY when no key is set', async () => {
    vi.stubEnv('MARTLLM_API_KEY', undefined);
    await expect(
      generateImage({ prompt: 'a paper boat' }, { cwd, settings, fetchImpl: vi.fn() }),
    ).rejects.toThrow('MARTLLM_API_KEY');
  });

  it('routes any other MartLLM image id under the martllm/ prefix', () => {
    expect(resolveModel('martllm/black-forest-labs/flux-3-1-text-to-image', {})).toMatchObject({
      provider: { id: 'martllm', apiKey: 'mart_test', baseUrl: 'https://api.martllm.com/v1' },
      remoteId: 'black-forest-labs/flux-3-1-text-to-image',
    });
  });

  it('registers the documented limits under its own prefix', () => {
    for (const [id, sizes, references] of [
      ['google/nano-banana-3', 5, 14],
      ['bytedance/seedream-5-0-flash', 0, 10],
      ['qwen/qwen-image-2-1', 0, 10],
      ['x-ai/grok-imagine-image-2-0', 0, 5],
    ] as const) {
      const entry = findBuiltInModel(`martllm/${id}`);
      expect(entry?.provider, id).toBe('martllm');
      expect(entry?.remoteId, id).toBe(id);
      expect(entry?.capabilities?.sizes?.length, id).toBe(sizes);
      expect(entry?.capabilities?.maxReferenceImages, id).toBe(references);
    }
  });
});
