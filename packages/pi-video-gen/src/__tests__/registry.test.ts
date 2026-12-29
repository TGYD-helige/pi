import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveModel, resolveProvider } from '../config.js';
import { missingKeyError } from '../errors.js';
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

  it('uses the wire provider’s label and media policy for custom routes', () => {
    const route = resolveModel(
      {
        customProviders: {
          relay: { api: 'ark', models: ['demo'], baseUrl: 'https://relay.example' },
        },
      },
      'demo',
    );
    expect(missingKeyError(route!.provider).message).toContain(
      'No API key configured for Volcengine Ark',
    );
    expect(route?.provider).toMatchObject({
      label: 'Volcengine Ark',
      trustMediaHost: true,
      apiKeyPath: 'pi-video-gen.customProviders.relay.apiKey',
    });
  });

  it('routes Sand through Ark without inheriting its endpoint or media trust', () => {
    expect(PROVIDERS.sand.adapter).toBe(PROVIDERS.ark.adapter);
    const sand = { apiKey: 'fixture', label: 'Ark', trustMediaHost: true };
    const provider = resolveProvider({ providers: { sand } }, 'sand');
    expect(provider).toMatchObject({
      label: 'Sand AI',
      trustMediaHost: false,
      baseUrl: 'https://api.sand.ai/compatible/ark/api/v3',
    });
  });
});
