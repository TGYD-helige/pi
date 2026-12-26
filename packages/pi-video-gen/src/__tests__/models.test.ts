import { describe, expect, it } from 'vitest';
import { createModelLookup } from '../model-index.js';
import { BUILT_IN_VIDEO_MODELS, findBuiltInModel } from '../models.js';
import { PROVIDERS } from '../registry.js';

describe('model registry', () => {
  it('resolves the current video releases with provider-specific defaults', () => {
    for (const [alias, id, provider, resolution, maxDuration] of [
      ['magi-2', 'magi-2', 'sand', '1080p', 30],
      ['seedance-2.6', 'dreamina-seedance-2-6-261215', 'ark', '720p', 30],
      ['seedance-2.6-flash', 'dreamina-seedance-2-6-flash-261215', 'ark', '720p', 30],
      ['seedance-2.5-flash', 'doubao-seedance-2-5-flash-261115', 'ark', '720p', 30],
      ['seedance-2.5', 'doubao-seedance-2-5-260628', 'ark', '720p', 30],
      ['minimax-h3-highspeed', 'MiniMax-H3-Highspeed', 'minimax', '768P', 15],
      ['minimax-h3-lite', 'MiniMax-H3-Lite', 'minimax', '768P', 15],
      ['minimax-h3-max-turbo', 'MiniMax-H3-Max-Turbo', 'minimax', '768P', 15],
      ['minimax-h3-mg', 'MiniMax-H3-MG', 'minimax', '768P', 15],
      ['minimax-h3-nc', 'MiniMax-H3-NC', 'minimax', '768P', 15],
      ['kling-4.5-preview', 'kling-4.5-preview', 'kling', '1080p', 45],
      ['kling-4.0', 'kling-4.0', 'kling', '1080p', 30],
      ['kling-4.0-flash', 'kling-4.0-flash', 'kling', '720p', 20],
      ['minimax-h3-max', 'MiniMax-H3-Max', 'minimax', '768P', 15],
      ['veo-3.1-fast', 'google/veo-3.1-fast', 'openrouter', '720p', 8],
      ['veo-3.1-lite', 'google/veo-3.1-lite', 'openrouter', '720p', 8],
      ['gemini-omni-1.1-flash', 'google/gemini-omni-1.1-flash', 'openrouter', '720p', 10],
      ['gemini-omni-1.2-flash', 'google/gemini-omni-1.2-flash', 'openrouter', '720p', 15],
      ['wan-3.0', 'wan3.0-video', 'dashscope', '1080P', 30],
      ['wan-3.0-prime', 'wan3.0-video-prime', 'dashscope', '1080P', 30],
      ['happywan', 'happywan', 'dashscope', '1080P', 45],
      ['happywan-prime', 'happywan-prime', 'dashscope', '1080P', 45],
      ['happywan-prime-us', 'happywan-prime-us', 'dashscope', '1080P', 45],
    ] as const) {
      const model = findBuiltInModel(alias);
      expect(model?.id, alias).toBe(id);
      expect(model?.provider).toBe(provider);
      expect(model?.defaultResolution).toBe(resolution);
      expect(model?.capabilities.durations[1]).toBe(maxDuration);
    }
    expect(findBuiltInModel('kling-4.5-preview')?.capabilities).toMatchObject({
      maxReferenceImages: 2,
      durations: [3, 45],
      resolutions: ['480p', '1080p'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
    });
    expect(findBuiltInModel('kling-4.5-preview')?.capabilities.aspectRatios).toContain('adaptive');
    for (const id of ['happywan', 'happywan-prime', 'happywan-prime-us']) {
      expect(findBuiltInModel(id)?.capabilities).toMatchObject({
        maxReferenceImages: 2,
        durations: [2, 45],
        resolutions: ['480P', '720P', '1080P'],
        nativeAudio: true,
        supportsFirstLastFrame: true,
      });
    }
    expect(findBuiltInModel('seedance-2.6')?.capabilities).toMatchObject({
      durations: [4, 30],
      resolutions: ['720p', '1080p', '4k'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
      referenceAssetModalities: ['image', 'video', 'audio'],
    });
    expect(findBuiltInModel('seedance-2.6-flash')?.capabilities).toMatchObject({
      durations: [4, 30],
      resolutions: ['720p', '1080p'],
      nativeAudio: true,
      supportsFirstLastFrame: true,
      referenceAssetModalities: ['image', 'video', 'audio'],
    });
    expect(findBuiltInModel('seedance-2.5')?.capabilities.maxReferenceImages).toBe(30);
    expect(findBuiltInModel('seedance-2.5')?.capabilities.maxReferenceVideos).toBe(10);
    expect(findBuiltInModel('minimax-h3-max')?.capabilities.durations).toEqual([5, 15]);
    expect(findBuiltInModel('happyhorse-1.1')?.capabilities.resolutions).toContain('480P');
    expect(findBuiltInModel('seedance-2.0')?.capabilities.resolutions).toContain('4k');
  });

  it('preserves the published ordering even when a provider has later releases', () => {
    const ids = BUILT_IN_VIDEO_MODELS.map((model) => model.id);
    expect(ids[0]).toBe('magi-2');
    expect(ids.slice(14, 18)).toEqual([
      'google/veo-3.1',
      'MiniMax-H3',
      'doubao-seedance-2-0-mini-260615',
      'google/veo-3.1-fast',
    ]);
    expect(ids.slice(31, 33)).toEqual(['happywan-prime-us', 'loopling/pixverse-v7']);
  });

  it('resolves each provider model and alias to its owner, including case variants', () => {
    for (const [provider, definition] of Object.entries(PROVIDERS)) {
      for (const model of definition.models) {
        for (const name of [model.id, ...model.aliases]) {
          expect(findBuiltInModel(`  ${name.toUpperCase()} `)).toMatchObject({
            id: model.id,
            provider,
          });
        }
      }
    }
  });

  it.each([
    { id: 'MODEL-1', aliases: [] },
    { id: 'alias-1', aliases: [] },
    { id: 'model-2', aliases: ['Model-1'] },
    { id: 'model-2', aliases: ['ALIAS-1'] },
  ])('rejects an ambiguous built-in name from %j', (other) => {
    expect(() => createModelLookup([{ id: 'model-1', aliases: ['alias-1'] }, other])).toThrow(
      /duplicate/i,
    );
  });

  it('keeps aliases that repeat their own model ID', () => {
    const find = createModelLookup([{ id: 'MiniMax-H3', aliases: ['minimax-h3', 'h3'] }]);
    expect(find(' minimax-H3 ')?.id).toBe('MiniMax-H3');
    expect(find('h3')?.id).toBe('MiniMax-H3');
  });

  it('contains only named models with valid defaults', () => {
    expect(BUILT_IN_VIDEO_MODELS.length).toBeGreaterThanOrEqual(46);
    for (const m of BUILT_IN_VIDEO_MODELS) {
      expect(m.id.trim()).not.toBe('');
      expect(m.id).not.toMatch(/placeholder/i);
      expect(m.capabilities.durations[0]).toBeLessThan(m.capabilities.durations[1]);
      expect(m.defaultResolution).toBeOneOf(m.capabilities.resolutions);
      expect(m.defaultAspectRatio).toBeOneOf(m.capabilities.aspectRatios);
    }
  });

  it('minimax entry: v2 contract — 768P/2K, flf, no audio, no adaptive ratio', () => {
    const h3 = findBuiltInModel('minimax-h3')!;
    expect(h3.id).toBe('MiniMax-H3');
    expect(h3.provider).toBe('minimax');
    expect(h3.capabilities.resolutions).toEqual(['480P', '768P', '2K']);
    expect(h3.capabilities.aspectRatios).not.toContain('adaptive');
    expect(h3.capabilities.nativeAudio).toBe(true);
    expect(h3.capabilities.supportsFirstLastFrame).toBe(true);
    expect(h3.capabilities.durations).toEqual([4, 15]);
    expect(findBuiltInModel('MiniMax-H3')?.id).toBe('MiniMax-H3');
    expect(findBuiltInModel('h3')?.id).toBe('MiniMax-H3');
  });

  it('loopling entries: prefixed ids leave the vendor routes alone, frames per model', () => {
    for (const id of ['happywan', 'kling-4.0', 'magi-2', 'seedance-2.5']) {
      expect(findBuiltInModel(id)?.provider, id).not.toBe('loopling');
      expect(findBuiltInModel(`loopling/${id}`)?.provider, id).toBe('loopling');
    }
    for (const [id, frames, resolution] of [
      ['seedance-2.5', 2, '720p'],
      ['pixverse-v7', 1, '720p'],
      ['muse-video-2', 1, '720p'],
      ['magi-2', 0, '1080p'],
    ] as const) {
      const model = findBuiltInModel(`loopling/${id}`);
      expect(model?.capabilities.maxReferenceImages, id).toBe(frames);
      expect(model?.capabilities.supportsFirstLastFrame, id).toBe(frames === 2);
      expect(model?.defaultResolution, id).toBe(resolution);
    }
  });

  it('aliases always carry a version marker (no vendor-name aliases)', () => {
    // A version-less alias (seedance, kling, minimax) becomes ambiguous the
    // day the next model generation ships — the registry must never regain one.
    for (const m of BUILT_IN_VIDEO_MODELS) {
      for (const alias of m.aliases) {
        expect(alias, `${m.id} alias "${alias}" has no version marker`).toMatch(/\d/);
      }
    }
  });

  it('version-less vendor aliases do not resolve', () => {
    for (const alias of [
      'seedance',
      'seedance-fast',
      'seedance-mini',
      'seedance-std',
      'happyhorse',
      'kling',
      'kling-turbo',
      'kling-omni',
      'veo',
      'minimax',
    ]) {
      expect(findBuiltInModel(alias), alias).toBeUndefined();
    }
  });

  it('veo entry: openrouter provider, audio + flf, 4-8s', () => {
    const veo = findBuiltInModel('veo-3.1')!;
    expect(veo.id).toBe('google/veo-3.1');
    expect(veo.provider).toBe('openrouter');
    expect(veo.capabilities.nativeAudio).toBe(true);
    expect(veo.capabilities.supportsFirstLastFrame).toBe(true);
    expect(veo.capabilities.durations).toEqual([4, 8]);
  });

  it('kling entries: turbo silent, omni audio-capable', () => {
    const turbo = findBuiltInModel('kling-v3-turbo')!;
    expect(turbo.id).toBe('kling-3.0-turbo');
    expect(turbo.provider).toBe('kling');
    expect(turbo.capabilities.nativeAudio).toBe(false);
    expect(turbo.capabilities.supportsFirstLastFrame).toBe(false);
    const omni = findBuiltInModel('kling-v3-omni')!;
    expect(omni.id).toBe('kling-3.0');
    expect(omni.capabilities.nativeAudio).toBe(true);
    expect(omni.capabilities.supportsFirstLastFrame).toBe(true);
    expect(omni.capabilities.resolutions).toContain('4k');
  });

  it('happyhorse entries: dashscope provider, no audio, no last-frame', () => {
    const hh = findBuiltInModel('happyhorse-1.1')!;
    expect(hh.id).toBe('happyhorse-1.1');
    expect(hh.provider).toBe('dashscope');
    expect(hh.capabilities.nativeAudio).toBe(false);
    expect(hh.capabilities.supportsFirstLastFrame).toBe(false);
    expect(hh.capabilities.maxReferenceImages).toBe(9);
  });

  it('resolves the seedance 2.0 aliases to their dated model ids', () => {
    expect(findBuiltInModel('seedance-2.0')?.id).toBe('doubao-seedance-2-0-260128');
    expect(findBuiltInModel('seedance-2.0-fast')?.id).toBe('doubao-seedance-2-0-fast-260128');
    expect(findBuiltInModel('seedance-2.0-mini')?.id).toBe('doubao-seedance-2-0-mini-260615');
  });

  it('declares current-account trusted image/video/audio assets for Seedance 2.0', () => {
    for (const id of ['seedance-2.0', 'seedance-2.0-fast', 'seedance-2.0-mini']) {
      const capabilities = findBuiltInModel(id)!.capabilities;
      expect(capabilities.referenceAssetModalities).toEqual(['image', 'video', 'audio']);
      expect(capabilities.maxReferenceImages).toBe(9);
      expect(capabilities.maxReferenceVideos).toBe(3);
      expect(capabilities.maxReferenceAudios).toBe(3);
    }
    expect(
      findBuiltInModel('kling-v3-turbo')!.capabilities.referenceAssetModalities,
    ).toBeUndefined();
  });

  it('fast/mini cap resolution at 720p', () => {
    for (const id of ['seedance-2.0-fast', 'seedance-2.0-mini']) {
      const caps = findBuiltInModel(id)!.capabilities;
      expect(caps.resolutions).not.toContain('1080p');
    }
  });

  it('returns undefined for unknown ids', () => {
    expect(findBuiltInModel('nonexistent-video-99')).toBeUndefined();
    expect(findBuiltInModel('')).toBeUndefined();
  });
});
