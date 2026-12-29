import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { listConfiguredProviders } from '../config.js';
import { PROVIDERS } from '../registry.js';

describe('built-in image providers', () => {
  it('registers every provider module under its filename', () => {
    const files = readdirSync(new URL('../providers/', import.meta.url), { withFileTypes: true });
    expect(Object.keys(PROVIDERS).sort()).toEqual(
      files
        .filter(
          (file) => file.isFile() && file.name.endsWith('.ts') && !file.name.endsWith('.d.ts'),
        )
        .map((file) => file.name.slice(0, -3))
        .sort(),
    );
  });

  it('keeps the published provider order and each route’s own key and endpoint', () => {
    const routes = listConfiguredProviders({
      providers: {
        openai: { apiKey: 'a' },
        gemini: { apiKey: 'b' },
        dashscope: { apiKey: 'c' },
        openrouter: { apiKey: 'd' },
        ark: { apiKey: 'e' },
        loopling: { apiKey: 'f' },
      },
    });
    expect(routes.map(({ id, api, apiKey, baseUrl }) => [id, api, apiKey, baseUrl])).toEqual([
      ['openai', 'openai', 'a', 'https://api.openai.com/v1'],
      ['gemini', 'gemini', 'b', 'https://generativelanguage.googleapis.com/v1beta'],
      ['dashscope', 'dashscope', 'c', 'https://dashscope.aliyuncs.com/api/v1'],
      ['openrouter', 'openrouter', 'd', 'https://openrouter.ai/api/v1'],
      ['ark', 'ark', 'e', 'https://ark.cn-beijing.volces.com/api/v3'],
      ['loopling', 'openai', 'f', 'https://loopling.ai/v1'],
    ]);
    expect(routes.map(({ envVar }) => envVar)).toEqual([
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'DASHSCOPE_API_KEY',
      'OPENROUTER_API_KEY',
      'ARK_API_KEY',
      'LOOPLING_API_KEY',
    ]);
    expect(PROVIDERS.loopling.adapter).toBe(PROVIDERS.openai.adapter);
  });
});
