import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveProvider } from '../config.js';
import { providerLabel } from '../errors.js';
import { PROVIDERS } from '../providers/registry.js';

describe('built-in video providers', () => {
  it('registers every provider module under its filename', () => {
    const files = readdirSync(new URL('../providers/', import.meta.url));
    expect(Object.keys(PROVIDERS).sort()).toEqual(
      files
        .filter((file) => file.endsWith('.provider.ts'))
        .map((file) => file.split('.')[0])
        .sort(),
    );
  });

  it('routes Sand through Ark without inheriting its endpoint or media trust', () => {
    expect(PROVIDERS.sand.adapter).toBe(PROVIDERS.ark.adapter);
    expect(providerLabel('sand')).toBe('Sand AI');
    expect(resolveProvider({}, 'sand').baseUrl).toBe('https://api.sand.ai/compatible/ark/api/v3');
    expect(PROVIDERS.sand).not.toHaveProperty('trustMediaHost', true);
  });
});
