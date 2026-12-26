import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveProvider } from '../config.js';
import { providerLabel } from '../errors.js';
import { PROVIDERS } from '../registry.js';

describe('built-in video providers', () => {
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

  it('routes Sand through Ark without inheriting its endpoint or media trust', () => {
    expect(PROVIDERS.sand.adapter).toBe(PROVIDERS.ark.adapter);
    expect(providerLabel('sand')).toBe('Sand AI');
    expect(resolveProvider({}, 'sand').baseUrl).toBe('https://api.sand.ai/compatible/ark/api/v3');
    expect(PROVIDERS.sand).not.toHaveProperty('trustMediaHost', true);
  });
});
