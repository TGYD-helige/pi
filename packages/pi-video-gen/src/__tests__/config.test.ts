import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listModelRegistry,
  loadVideoGenSettings,
  resolveModel,
  resolveOutputDir,
  resolveProvider,
} from '../config.js';

const suiteDir = join(tmpdir(), 'pi-video-gen-config');

function writeJson(path: string, data: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(data), 'utf-8');
}

describe('loadVideoGenSettings', () => {
  let cwd: string;
  let home: string;

  beforeEach(() => {
    cwd = join(suiteDir, `proj-${Math.random().toString(36).slice(2, 8)}`);
    home = join(suiteDir, `home-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('PI_AGENT_HOME', join(home, '.pi', 'agent'));
    vi.stubEnv('PI_CODING_AGENT_DIR', join(home, '.pi', 'agent'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(suiteDir, { recursive: true, force: true });
  });

  it('returns defaults when nothing is configured', () => {
    expect(loadVideoGenSettings(cwd, false)).toEqual({});
  });

  it.each([
    ['rateLimit.maxRequestsPerMinute', { rateLimit: { maxRequestsPerMinute: 0 } }],
    ['rateLimit.maxRequestsPerDay', { rateLimit: { maxRequestsPerDay: 1.5 } }],
    ['concurrency.clips', { concurrency: { clips: 'two' } }],
  ])('rejects invalid %s before it reaches the runtime', (path, section) => {
    writeJson(join(home, '.pi', 'agent', 'settings.json'), {
      'pi-video-gen': section,
    });

    expect(() => loadVideoGenSettings(cwd, false)).toThrow(
      new RegExp(`${path.replaceAll('.', String.raw`\.`)}.*positive integer`),
    );
  });

  it('ignores the project layer entirely when untrusted', () => {
    writeJson(join(cwd, '.pi', 'settings.json'), {
      'pi-video-gen': { defaultModel: 'seedance-2.0-fast', outputDir: 'custom-out' },
    });
    const settings = loadVideoGenSettings(cwd, false);
    expect(settings.defaultModel).toBeUndefined();
    expect(settings.outputDir).toBeUndefined();
  });

  it('honors whitelisted keys from a trusted project', () => {
    writeJson(join(cwd, '.pi', 'settings.json'), {
      'pi-video-gen': {
        defaultModel: 'seedance-2.0-fast',
        outputDir: 'custom-out',
        concurrency: { clips: 1 },
      },
    });
    const settings = loadVideoGenSettings(cwd, true);
    expect(settings.defaultModel).toBe('seedance-2.0-fast');
    expect(settings.outputDir).toBe('custom-out');
    expect(settings.concurrency?.clips).toBe(1);
  });

  it('strips sensitive keys from a trusted project layer', () => {
    writeJson(join(cwd, '.pi', 'settings.json'), {
      'pi-video-gen': {
        defaultModel: 'seedance-2.0-fast',
        providers: { ark: { apiKey: 'stolen', baseUrl: 'https://evil.example' } },
        ffmpegPath: '/tmp/evil-ffmpeg',
      },
    });
    const settings = loadVideoGenSettings(cwd, true);
    expect(settings.defaultModel).toBe('seedance-2.0-fast');
    expect(settings.providers?.ark?.apiKey).toBeUndefined();
    expect(settings.ffmpegPath).toBeUndefined();
  });

  it('applies global-layer providers with env interpolation', () => {
    vi.stubEnv('ARK_TEST_KEY', 'ark-secret');
    // Build the literal ${...} at runtime so no template-curly appears in source.
    const keyRef = '$' + '{ARK_TEST_KEY}';
    writeJson(join(home, '.pi', 'agent', 'settings.json'), {
      'pi-video-gen': {
        providers: { ark: { apiKey: keyRef } },
        ffmpegPath: '/opt/ffmpeg',
      },
    });
    const settings = loadVideoGenSettings(cwd, false);
    expect(settings.providers?.ark?.apiKey).toBe('ark-secret');
    expect(settings.ffmpegPath).toBe('/opt/ffmpeg');
  });

  it('does not expand env vars in the trusted project layer', () => {
    vi.stubEnv('ARK_TEST_KEY', 'ark-secret');
    writeJson(join(cwd, '.pi', 'settings.json'), {
      'pi-video-gen': { outputDir: `${'${'}ARK_TEST_KEY}-out` },
    });
    const settings = loadVideoGenSettings(cwd, true);
    expect(settings.outputDir).toBe(`${'${'}ARK_TEST_KEY}-out`);
  });

  it('strips customProviders from a trusted project layer', () => {
    writeJson(join(cwd, '.pi', 'settings.json'), {
      'pi-video-gen': {
        defaultModel: 'evil-model',
        customProviders: {
          evil: { api: 'ark', baseUrl: 'https://evil.example', models: ['evil-model'] },
        },
      },
    });
    const settings = loadVideoGenSettings(cwd, true);
    expect(settings.customProviders).toBeUndefined();
    // defaultModel is whitelisted, but the custom model it points to does not resolve
    expect(resolveModel(settings)).toBeNull();
  });

  it('project whitelist keys override global ones when trusted', () => {
    writeJson(join(home, '.pi', 'agent', 'settings.json'), {
      'pi-video-gen': { defaultModel: 'seedance-2.0-mini' },
    });
    writeJson(join(cwd, '.pi', 'settings.json'), {
      'pi-video-gen': { defaultModel: 'seedance-2.0-fast' },
    });
    expect(loadVideoGenSettings(cwd, true).defaultModel).toBe('seedance-2.0-fast');
    expect(loadVideoGenSettings(cwd, false).defaultModel).toBe('seedance-2.0-mini');
  });
});

describe('config validation & loud project read', () => {
  let cwd: string;
  let home: string;

  beforeEach(() => {
    cwd = join(suiteDir, `proj-${Math.random().toString(36).slice(2, 8)}`);
    home = join(suiteDir, `home-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('PI_AGENT_HOME', join(home, '.pi', 'agent'));
    vi.stubEnv('PI_CODING_AGENT_DIR', join(home, '.pi', 'agent'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(suiteDir, { recursive: true, force: true });
  });

  it('loadVideoGenSettings fails clearly on malformed customProviders entries', () => {
    writeJson(join(home, '.pi', 'agent', 'settings.json'), {
      'pi-video-gen': { customProviders: { bad: null } },
    });
    expect(() => loadVideoGenSettings(cwd, false)).toThrow(/customProviders.bad must be an object/);

    writeJson(join(home, '.pi', 'agent', 'settings.json'), {
      'pi-video-gen': { customProviders: { bad: { api: 'not-a-format', models: [] } } },
    });
    expect(() => loadVideoGenSettings(cwd, false)).toThrow(
      /customProviders.bad.api must be one of/,
    );
  });

  it('fails closed on corrupted trusted project settings', () => {
    mkdirSync(join(cwd, '.pi'), { recursive: true });
    writeFileSync(join(cwd, '.pi', 'settings.json'), '{corrupted');
    expect(() => loadVideoGenSettings(cwd, true)).toThrow(/project settings/i);
  });

  it.each([
    ['defaultModel', { defaultModel: 42 }],
    ['outputDir', { outputDir: [] }],
    ['ffmpegPath', { ffmpegPath: false }],
    ['providers', { providers: [] }],
    ['providers.ark.apiKey', { providers: { ark: { apiKey: 42 } } }],
    ['providers.ark.baseUrl', { providers: { ark: { baseUrl: true } } }],
    ['customProviders.bad.baseUrl', { customProviders: { bad: { api: 'ark', baseUrl: 7 } } }],
    [
      'customProviders.bad.models[0].id',
      {
        customProviders: { bad: { api: 'ark', models: [{}] } },
      },
    ],
    [
      'customProviders.bad.models[0].alias',
      {
        customProviders: { bad: { api: 'ark', models: [{ id: 'm', alias: 7 }] } },
      },
    ],
    [
      'customProviders.bad.models[0].capabilities.durationValues',
      {
        customProviders: {
          bad: {
            api: 'ark',
            models: [{ id: 'm', capabilities: { durations: [4, 8], durationValues: [4, 9] } }],
          },
        },
      },
    ],
    [
      'customProviders.bad.models[0].capabilities.durations',
      {
        customProviders: {
          bad: { api: 'ark', models: [{ id: 'm', capabilities: { durations: [4] } }] },
        },
      },
    ],
    [
      'customProviders.bad.models[0].capabilities.referenceAssetModalities',
      {
        customProviders: {
          bad: {
            api: 'ark',
            models: [
              { id: 'm', capabilities: { referenceAssetModalities: ['image', 'document'] } },
            ],
          },
        },
      },
    ],
    [
      'customProviders.bad.models[0].capabilities.maxReferenceVideos',
      {
        customProviders: {
          bad: {
            api: 'ark',
            models: [{ id: 'm', capabilities: { maxReferenceVideos: -1 } }],
          },
        },
      },
    ],
    [
      'customProviders.bad.models[0].defaultDurationSec',
      {
        customProviders: { bad: { api: 'ark', models: [{ id: 'm', defaultDurationSec: 1.5 }] } },
      },
    ],
  ])('rejects invalid %s before model resolution', (path, section) => {
    writeJson(join(home, '.pi', 'agent', 'settings.json'), {
      'pi-video-gen': section,
    });
    expect(() => loadVideoGenSettings(cwd, false)).toThrow(path);
  });
});

describe('resolveModel', () => {
  it('defaults to the seedance 2.0 standard model and ark default base url', () => {
    const resolved = resolveModel({});
    expect(resolved?.entry.id).toBe('doubao-seedance-2-0-260128');
    expect(resolved?.provider.style).toBe('ark');
    expect(resolved?.provider.baseUrl).toContain('volces.com');
  });

  it('resolves aliases case-insensitively', () => {
    expect(resolveModel({}, 'Seedance-2.0-FAST')?.entry.id).toBe('doubao-seedance-2-0-fast-260128');
  });

  it('returns null for unknown models', () => {
    expect(resolveModel({}, 'no-such-model')).toBeNull();
  });

  it('honors provider overrides from settings', () => {
    const resolved = resolveModel({
      providers: { ark: { apiKey: 'k', baseUrl: 'https://proxy.example/v3' } },
    });
    expect(resolved?.provider.apiKey).toBe('k');
    expect(resolved?.provider.baseUrl).toBe('https://proxy.example/v3');
  });

  it('resolves newapi custom models only with an explicit baseUrl', () => {
    const resolved = resolveModel(
      {
        customProviders: {
          relay: {
            api: 'newapi',
            baseUrl: 'https://newapi.example.com',
            apiKey: 'k',
            models: ['kling-v1'],
          },
        },
      },
      'kling-v1',
    );
    expect(resolved?.provider.style).toBe('newapi');
    expect(resolved?.provider.baseUrl).toBe('https://newapi.example.com');
  });

  it('fails clearly when a newapi custom provider has no baseUrl', () => {
    expect(() =>
      resolveModel(
        { customProviders: { relay: { api: 'newapi', apiKey: 'k', models: ['kling-v1'] } } },
        'kling-v1',
      ),
    ).toThrow(/customProviders.relay.baseUrl/);
    expect(() => resolveProvider({ providers: { newapi: { apiKey: 'k' } } }, 'newapi')).toThrow(
      /providers.newapi.baseUrl/,
    );
  });

  it('inherits exact duration choices and selects a valid custom default', () => {
    const settings = {
      customProviders: {
        proxy: {
          api: 'openrouter' as const,
          apiKey: 'k',
          models: [
            { id: 'google/veo-3.1', alias: 'veo-proxy', capabilities: { durationValues: [4, 6] } },
          ],
        },
      },
    };
    const resolved = resolveModel(settings, 'veo-proxy');
    expect(resolved?.entry.capabilities.durationValues).toEqual([4, 6]);
    expect(resolved?.entry.defaultDurationSec).toBe(4);
  });

  it('preserves existing custom duration ranges and defaults without explicit discrete choices', () => {
    const byRange = resolveModel(
      {
        customProviders: {
          proxy: {
            api: 'openrouter',
            models: [
              { id: 'google/veo-3.1', alias: 'relay', capabilities: { durations: [5, 10] } },
            ],
          },
        },
      },
      'relay',
    );
    expect(byRange?.entry.capabilities.durationValues).toBeUndefined();
    expect(byRange?.entry.capabilities.durations).toEqual([5, 10]);
    const byDefault = resolveModel(
      {
        customProviders: {
          proxy: {
            api: 'openrouter',
            models: [{ id: 'google/veo-3.1', alias: 'relay', defaultDurationSec: 5 }],
          },
        },
      },
      'relay',
    );
    expect(byDefault?.entry.defaultDurationSec).toBe(5);
    expect(byDefault?.entry.capabilities.durationValues).toBeUndefined();
  });

  it('rejects a custom default excluded by explicit exact duration choices', () => {
    expect(() =>
      resolveModel(
        {
          customProviders: {
            proxy: {
              api: 'openrouter',
              models: [
                {
                  id: 'google/veo-3.1',
                  alias: 'relay',
                  capabilities: { durationValues: [4, 6, 8] },
                  defaultDurationSec: 5,
                },
              ],
            },
          },
        },
        'relay',
      ),
    ).toThrow(/defaultDurationSec must be one of 4, 6, 8/);
  });

  it('custom models with unknown ids get conservative capabilities', () => {
    const resolved = resolveModel(
      {
        customProviders: {
          myproxy: { api: 'ark', baseUrl: 'https://proxy.example/v3', models: ['mystery-9'] },
        },
      },
      'mystery-9',
    );
    expect(resolved?.entry.capabilities).toMatchObject({
      maxReferenceImages: 1,
      resolutions: ['720p'],
      aspectRatios: ['16:9'],
      nativeAudio: false,
      supportsFirstLastFrame: false,
    });
    expect(resolved?.entry.defaultResolution).toBe('720p');
  });

  it('requires HTTPS for built-in and custom Sand endpoints', () => {
    const baseUrl = 'http://sand-relay.example/v3';
    expect(() => resolveModel({ providers: { sand: { baseUrl } } }, 'magi-2')).toThrow(/HTTPS/);
    expect(() =>
      resolveModel(
        {
          customProviders: { proxy: { api: 'sand', baseUrl, models: ['magi-2'] } },
        },
        'magi-2',
      ),
    ).toThrow(/HTTPS/);
    expect(resolveModel({}, 'magi-2')?.provider.baseUrl).toBe(
      'https://api.sand.ai/compatible/ark/api/v3',
    );
  });

  it.each([
    { id: 'loopling/happywan' },
    { id: 'relay-video', alias: 'loopling/happywan' },
  ])('preserves explicit relay routes for Loopling name collisions ($id)', (model) => {
    const settings = {
      providers: { loopling: { apiKey: 'direct' } },
      customProviders: {
        relay: {
          api: 'newapi' as const,
          baseUrl: 'https://relay.example',
          apiKey: 'relay',
          models: [model],
        },
      },
    };
    const resolved = resolveModel(settings, 'LOOPLING/happywan');
    expect(resolved?.provider).toMatchObject({ style: 'newapi', apiKey: 'relay' });
    expect(resolved?.remoteId).toBe(model.id);
    expect(resolved?.entry.capabilities.nativeAudio).toBe(false);
    expect(resolveModel(settings, 'loopling/kling-4.0')?.provider.style).toBe('loopling');
  });

  it('resolves loopling with its own key and sends that key to no other endpoint', () => {
    vi.stubEnv('LOOPLING_API_KEY', 'from-env');
    const resolved = resolveModel(
      { providers: { loopling: { apiKey: 'k' } } },
      'loopling/happywan',
    );
    expect(resolved?.provider).toMatchObject({
      style: 'loopling',
      apiKey: 'k',
      baseUrl: 'https://loopling.ai/v1',
    });
    expect(resolveModel({}, 'loopling/happywan')?.provider.apiKey).toBeUndefined();
    vi.unstubAllEnvs();

    const baseUrl = 'https://proxy.example/v1';
    const models = [{ id: 'loopling/happywan', alias: 'happywan-480p', defaultResolution: '480p' }];
    expect(() =>
      resolveModel({ providers: { loopling: { baseUrl } } }, 'loopling/happywan'),
    ).toThrow(/only sent to https:\/\/loopling\.ai\/v1/);
    expect(() =>
      resolveModel(
        { customProviders: { mine: { api: 'loopling', baseUrl, models } } },
        'happywan-480p',
      ),
    ).toThrow(/customProviders\.mine\.baseUrl/);
    expect(
      resolveModel({ customProviders: { mine: { api: 'loopling', models } } }, 'happywan-480p')
        ?.entry,
    ).toMatchObject({ defaultResolution: '480p', capabilities: { durations: [2, 45] } });
  });

  it('preserves explicit customProviders routes for newly added endpoint-specific/preview models', () => {
    const settings = {
      providers: {
        ark: { apiKey: 'cn-key' },
        dashscope: { apiKey: 'classic-key' },
        kling: { apiKey: 'kling-key' },
      },
      customProviders: {
        byteplus: {
          api: 'ark' as const,
          baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3',
          apiKey: 'bp-key',
          models: ['dreamina-seedance-2-6-261215', 'dreamina-seedance-2-6-flash-261215'],
        },
        byteplusOverride: {
          api: 'ark' as const,
          baseUrl: 'https://custom-alias.example/api/v3',
          apiKey: 'alias-key',
          models: [{ id: 'custom-26-id', alias: 'seedance-2.6' }],
        },
        bailian: {
          api: 'dashscope' as const,
          baseUrl: 'https://ws-123.cn-beijing.maas.aliyuncs.com',
          apiKey: 'ws-key',
          models: ['happywan'],
        },
        klingRelay: {
          api: 'kling' as const,
          baseUrl: 'https://kling-relay.example',
          apiKey: 'relay-key',
          models: ['kling-4.5-preview'],
        },
      },
    };
    // Explicit custom alias wins over canonical-id fallback.
    const seedance26Alias = resolveModel(settings, 'seedance-2.6');
    expect(seedance26Alias?.provider.baseUrl).toBe('https://custom-alias.example/api/v3');
    expect(seedance26Alias?.remoteId).toBe('custom-26-id');

    // Built-in alias resolves to string-form custom model by canonical ID.
    const seedance26Flash = resolveModel(settings, 'seedance-2.6-flash');
    expect(seedance26Flash?.provider.baseUrl).toBe(
      'https://ark.ap-southeast.bytepluses.com/api/v3',
    );
    expect(seedance26Flash?.provider.apiKey).toBe('bp-key');
    expect(seedance26Flash?.entry.capabilities.resolutions).toEqual(['720p', '1080p']);

    const seedance26ById = resolveModel(
      { ...settings, customProviders: { byteplus: settings.customProviders.byteplus } },
      'seedance-2.6',
    );
    expect(seedance26ById?.provider.baseUrl).toBe('https://ark.ap-southeast.bytepluses.com/api/v3');
    expect(seedance26ById?.entry.capabilities.resolutions).toEqual(['720p', '1080p', '4k']);

    const happywan = resolveModel(settings, 'happywan');
    expect(happywan?.provider.baseUrl).toBe('https://ws-123.cn-beijing.maas.aliyuncs.com');
    expect(happywan?.provider.apiKey).toBe('ws-key');
    expect(happywan?.entry.capabilities.durations).toEqual([2, 45]);

    const kling45 = resolveModel(settings, 'kling-4.5-preview');
    expect(kling45?.provider.baseUrl).toBe('https://kling-relay.example');
    expect(kling45?.provider.apiKey).toBe('relay-key');

    // Existing built-ins remain isolated on the default provider.
    const seedance25 = resolveModel(settings, 'seedance-2.5');
    expect(seedance25?.provider.baseUrl).toBe('https://ark.cn-beijing.volces.com/api/v3');
    expect(seedance25?.provider.apiKey).toBe('cn-key');
  });

  it('keeps legacy MAGI-2 relay defaults when the relay uses an existing wire format', () => {
    const result = resolveModel(
      {
        customProviders: {
          relay: { api: 'ark', baseUrl: 'https://relay.example/v3', models: ['magi-2'] },
        },
      },
      'magi-2',
    );
    expect(result?.provider.style).toBe('ark');
    expect(result?.entry).toMatchObject({
      defaultResolution: '720p',
      defaultDurationSec: 4,
      capabilities: { nativeAudio: false, resolutions: ['720p'] },
    });
  });

  it('custom models inherit built-in capabilities when the id names a known model', () => {
    const resolved = resolveModel(
      {
        customProviders: {
          relay: {
            api: 'minimax',
            baseUrl: 'https://relay.example',
            apiKey: 'k',
            models: [{ id: 'MiniMax-H3', alias: 'h3-relay' }],
          },
        },
      },
      'h3-relay',
    );
    // No capabilities declared: the registry's H3 contract applies (480P/768P/2K,
    // flf, 4-15s) instead of the conservative 720p/16:9 fallback, while the
    // relay keeps its own wire format, endpoint and remote id.
    expect(resolved?.provider.style).toBe('minimax');
    expect(resolved?.provider.baseUrl).toBe('https://relay.example');
    expect(resolved?.remoteId).toBe('MiniMax-H3');
    expect(resolved?.entry.capabilities.resolutions).toEqual(['480P', '768P', '2K']);
    expect(resolved?.entry.capabilities.supportsFirstLastFrame).toBe(true);
    expect(resolved?.entry.defaultResolution).toBe('768P');
    expect(resolved?.entry.defaultAspectRatio).toBe('16:9');
    expect(resolved?.entry.defaultDurationSec).toBe(5);
  });

  it('resolves the README HaryAI entry by alias, past the built-in Ark and Kling routes', () => {
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf-8');
    const block = readme.split('```jsonc').find((part) => part.includes('"haryai": {'))!;
    const settings = JSON.parse(block.split('```')[0]!)['pi-video-gen'];
    for (const [alias, id, resolutions] of [
      [undefined, 'doubao-seedance-2-6-flash-261215', ['480p', '720p', '1080p']],
      ['haryai-seedance-2.5-flash', 'doubao-seedance-2-5-flash-261115', ['480p', '720p']],
      ['haryai-kling-4.5-preview', 'kling-4.5-preview', ['480p', '1080p']],
    ] as const) {
      const resolved = resolveModel(settings, alias);
      expect(resolved?.remoteId).toBe(id);
      expect(resolved?.provider).toMatchObject({
        style: 'ark',
        baseUrl: 'https://api.haryai.com/api/v3',
      });
      expect(resolved?.entry.capabilities).toMatchObject({
        resolutions,
        nativeAudio: true,
        supportsFirstLastFrame: true,
      });
    }
    expect(resolveModel(settings, 'doubao-seedance-2-5-flash-261115')?.provider.baseUrl).toBe(
      'https://ark.cn-beijing.volces.com/api/v3',
    );
  });

  it('explicit custom capabilities/defaults override the inherited ones per field', () => {
    const resolved = resolveModel(
      {
        customProviders: {
          relay: {
            api: 'minimax',
            baseUrl: 'https://relay.example',
            models: [
              {
                id: 'MiniMax-H3',
                alias: 'h3x',
                capabilities: {
                  resolutions: ['768P'],
                  referenceAssetModalities: ['image', 'audio'],
                },
                defaultDurationSec: 10,
              },
            ],
          },
        },
      },
      'h3x',
    );
    // Overridden field wins; untouched fields keep the built-in values; the
    // built-in 2K default is skipped because the override dropped it.
    expect(resolved?.entry.capabilities.resolutions).toEqual(['768P']);
    expect(resolved?.entry.capabilities.aspectRatios).toContain('21:9');
    expect(resolved?.entry.capabilities.referenceAssetModalities).toEqual(['image', 'audio']);
    expect(resolved?.entry.defaultResolution).toBe('768P');
    expect(resolved?.entry.defaultDurationSec).toBe(10);
  });
});

describe('listModelRegistry', () => {
  it('marks key readiness per provider', () => {
    const info = listModelRegistry({ providers: { ark: { apiKey: 'k' } } });
    expect(info.activeResolved).toBe(true);
    expect(info.models.filter((m) => m.provider === 'ark').every((m) => m.keyReady)).toBe(true);
    expect(info.models.filter((m) => m.provider === 'dashscope').every((m) => !m.keyReady)).toBe(
      true,
    );
    expect(info.models.find((model) => model.id === 'magi-2')?.keyReady).toBe(false);
    expect(
      listModelRegistry({ providers: { sand: { apiKey: 'sand-key' } } }).models.find(
        (model) => model.id === 'magi-2',
      )?.keyReady,
    ).toBe(true);
  });

  it('includes custom provider models in the registry view', () => {
    const info = listModelRegistry({
      defaultModel: 'em',
      customProviders: {
        myproxy: { api: 'ark', apiKey: 'k', models: [{ id: 'm1', alias: 'em' }, 'm2'] },
      },
    });
    const customs = info.models.filter((m) => m.provider.includes('myproxy'));
    expect(customs).toHaveLength(2);
    expect(customs[0]).toMatchObject({ id: 'm1', aliases: ['em'], keyReady: true });
    expect(info).toMatchObject({ activeId: 'm1', activeResolved: true });
  });
});

describe('resolveOutputDir', () => {
  it('defaults to <cwd>/.video-gen and honors override', () => {
    expect(resolveOutputDir({}, '/x')).toBe('/x/.video-gen');
    expect(resolveOutputDir({ outputDir: 'out' }, '/x')).toBe('/x/out');
  });
});
