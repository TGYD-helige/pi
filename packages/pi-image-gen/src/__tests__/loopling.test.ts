import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveModel } from '../config.js';
import { generateImage } from '../generate.js';

const { safeFetchMock } = vi.hoisted(() => ({ safeFetchMock: vi.fn() }));

vi.mock('@amaster.ai/pi-shared', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  safeFetch: safeFetchMock,
}));

const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000005000115c46f250000000049454e44ae426082',
  'hex',
);

const settings = { defaultModel: 'loopling/seedream-5.0-flash' };

/** loopling's answer: every image as a link and in base64. */
function imagesResponse(count: number): Response {
  return Response.json({
    created: 1798259758,
    model: 'seedream-5.0-flash',
    output_format: 'png',
    data: Array.from({ length: count }, () => ({
      id: 'img_0b9f6c1e-5d3a-4c1b-9d57-2f1f4f0f7a10',
      url: 'https://files.example/image.png?signature=x',
      size: '2048x2048',
      b64_json: PNG_BYTES.toString('base64'),
    })),
  });
}

describe('loopling provider (OpenAI Images API)', () => {
  let cwd = '';

  beforeEach(() => {
    safeFetchMock.mockReset();
    cwd = mkdtempSync(join(tmpdir(), 'pi-image-gen-loopling-'));
    vi.stubEnv('LOOPLING_API_KEY', 'lpl-test');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });

  it.each([
    'seedream-5.0-flash',
    'private-model',
  ])('keeps custom loopling/%s routes', async (id) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => imagesResponse(1));
    await generateImage(
      { prompt: 'boat' },
      {
        cwd,
        fetchImpl,
        settings: {
          defaultModel: `loopling/${id}`,
          providers: { loopling: { apiKey: 'built-in' } },
          customProviders: {
            loopling: {
              api: 'openai',
              baseUrl: 'https://custom.example/v1',
              apiKey: 'custom',
              headers: { 'x-route': 'private' },
              models: [{ id: 'other' }],
            },
          },
        },
      },
    );
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://custom.example/v1/images/generations');
    expect(init?.headers).toMatchObject({ authorization: 'Bearer custom', 'x-route': 'private' });
    expect(JSON.parse(String(init?.body)).model).toBe(id);
  });

  it('preserves the full id for a catch-all without a built-in key', () => {
    vi.stubEnv('LOOPLING_API_KEY', undefined);
    expect(
      resolveModel(settings.defaultModel, {
        customProviders: { gateway: { api: 'openai' } },
      }),
    ).toMatchObject({ provider: { id: 'gateway' }, remoteId: settings.defaultModel });
  });

  it('text-to-image posts to /images/generations and saves every returned image', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => imagesResponse(2));
    const result = await generateImage(
      { prompt: 'a paper boat', size: '2K', n: 2, filename: 'boat' },
      { cwd, settings, fetchImpl },
    );

    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://loopling.ai/v1/images/generations');
    expect(init?.headers).toMatchObject({ authorization: 'Bearer lpl-test' });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'seedream-5.0-flash',
      prompt: 'a paper boat',
      n: 2,
      size: '2K',
    });
    expect(result.provider).toBe('loopling');
    expect(result.images).toHaveLength(2);
    for (const image of result.images) expect(readFileSync(image.path)).toEqual(PNG_BYTES);
    // The bytes are in the answer: its links are never fetched.
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [1, 'image'],
    [3, 'image[]'],
  ])('image-to-image posts %i reference image(s) to /images/edits as %s', async (count, field) => {
    const image = Array.from({ length: count }, (_, i) => join(cwd, `ref-${i}.png`));
    for (const path of image) writeFileSync(path, PNG_BYTES);
    const fetchImpl = vi.fn<typeof fetch>(async () => imagesResponse(1));
    const result = await generateImage(
      { prompt: 'make the boat red', image, size: '1.5K' },
      { cwd, settings, fetchImpl },
    );

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://loopling.ai/v1/images/edits');
    const form = init?.body as FormData;
    expect(form.get('model')).toBe('seedream-5.0-flash');
    expect(form.get('size')).toBe('1.5K');
    expect(form.getAll(field)).toHaveLength(count);
    expect(readFileSync(result.images[0]!.path)).toEqual(PNG_BYTES);
  });

  it.each([
    [400, 'invalid_size', 'seedream-5.0-flash makes no picture of size "4K". Send 1.5K or 2K.'],
    [504, 'generation_not_ready', 'Send the same request again within 15 minutes to get it.'],
  ])('keeps the reason of an HTTP %i response', async (status, code, message) => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ error: { type: 'api_error', code, message } }, { status }),
    );
    await expect(
      generateImage({ prompt: 'a paper boat' }, { cwd, settings, fetchImpl }),
    ).rejects.toMatchObject({ upstreamMessage: expect.stringContaining(code) });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('names LOOPLING_API_KEY when no key is set', async () => {
    vi.stubEnv('LOOPLING_API_KEY', undefined);
    await expect(
      generateImage({ prompt: 'a paper boat' }, { cwd, settings, fetchImpl: vi.fn() }),
    ).rejects.toThrow('LOOPLING_API_KEY');
  });

  it('keeps the model contract when the key is in settings', () => {
    vi.stubEnv('LOOPLING_API_KEY', undefined);
    const resolved = resolveModel(settings.defaultModel, {
      providers: { loopling: { apiKey: 'lpl-settings' } },
    });
    expect(resolved).toMatchObject({
      provider: { id: 'loopling', api: 'openai', apiKey: 'lpl-settings' },
      remoteId: 'seedream-5.0-flash',
      capabilities: { sizeRange: { tiers: ['1.5K', '2K'] }, maxReferenceImages: 10 },
    });
  });
});
