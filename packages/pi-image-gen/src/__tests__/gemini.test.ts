import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateImage } from '../generate.js';
import type { ImageGenSettings } from '../types.js';

const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000005000115c46f250000000049454e44ae426082',
  'hex',
);
const PNG_B64 = PNG_BYTES.toString('base64');
const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString(
  'base64',
);

describe('gemini provider (Nano Banana)', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function setupGeminiTest(): string {
    const cwd = mkdtempSync(join(tmpdir(), 'pi-image-gen-gemini-'));
    tmpDirs.push(cwd);
    vi.stubEnv('GEMINI_API_KEY', 'gem-test');
    return cwd;
  }

  async function captureBody(
    params: Record<string, unknown>,
    defaultModel = 'nano-banana-pro',
    expectedRemoteId = 'gemini-3-pro-image',
  ): Promise<Record<string, unknown>> {
    const cwd = setupGeminiTest();
    const settings: ImageGenSettings = { defaultModel };

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      calls.push({ url, body: JSON.parse(String((init as RequestInit)?.body ?? '{}')) });
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG_B64 } }] } },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    await generateImage({ prompt: 'a cat', ...params }, { cwd, settings, fetchImpl });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${expectedRemoteId}:generateContent`,
    );
    return calls[0]?.body ?? {};
  }

  it('forwards aspectRatio/imageSize into generationConfig.imageConfig', async () => {
    const body = await captureBody({ aspectRatio: '16:9', imageSize: '2K' });
    const config = body.generationConfig as Record<string, unknown>;
    expect(config.imageConfig).toEqual({ aspectRatio: '16:9', imageSize: '2K' });
  });

  it('routes nano-banana-3 to gemini-nano-banana-3 and forwards 8K imageSize', async () => {
    const body = await captureBody(
      { aspectRatio: '1:8', imageSize: '8K' },
      'nano-banana-3',
      'gemini-nano-banana-3',
    );
    const config = body.generationConfig as Record<string, unknown>;
    expect(config.imageConfig).toEqual({ aspectRatio: '1:8', imageSize: '8K' });
  });

  it('omits imageConfig when neither knob is passed', async () => {
    const body = await captureBody({});
    const config = body.generationConfig as Record<string, unknown>;
    expect(config.imageConfig).toBeUndefined();
    expect(config.candidateCount).toBe(1);
  });

  it('sniffs JPEG bytes as .jpg even when a gateway omits inlineData.mimeType', async () => {
    const cwd = setupGeminiTest();

    const fetchImpl: typeof fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { data: JPEG_B64 } }] } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    const result = await generateImage(
      { prompt: 'an opaque photo', filename: 'photo' },
      { cwd, settings: { defaultModel: 'nano-banana-3' }, fetchImpl },
    );
    expect(result.images).toHaveLength(1);
    expect(result.images[0]?.mimeType).toBe('image/jpeg');
    expect(result.images[0]?.path).toMatch(/photo\.jpg$/);
  });

  it('saves >20 MiB 8K PNG outputs and accepts them as follow-up reference inputs', async () => {
    const cwd = setupGeminiTest();
    const largePng = Buffer.concat([PNG_BYTES, Buffer.alloc(21 * 1024 * 1024)]);
    const largePngB64 = largePng.toString('base64');
    const seenBodies: Array<Record<string, unknown>> = [];

    const fetchImpl: typeof fetch = (async (_input, init) => {
      seenBodies.push(JSON.parse(String((init as RequestInit)?.body ?? '{}')));
      const data = seenBodies.length === 1 ? largePngB64 : PNG_B64;
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data } }] } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const first = await generateImage(
      { prompt: '8k scene', imageSize: '8K', filename: 'scene-8k' },
      { cwd, settings: { defaultModel: 'nano-banana-3' }, fetchImpl },
    );
    expect(first.images).toHaveLength(1);
    expect(readFileSync(first.images[0]!.path).byteLength).toBe(largePng.byteLength);

    const edited = await generateImage(
      { prompt: 'adjust lighting', image: [first.images[0]!.path] },
      { cwd, settings: { defaultModel: 'nano-banana-3' }, fetchImpl },
    );
    expect(edited.images).toHaveLength(1);
    const parts = (seenBodies[1]?.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!
      .parts;
    expect(parts[0]).toEqual({
      inline_data: { mime_type: 'image/png', data: largePngB64 },
    });
  });
});
