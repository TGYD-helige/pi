import { PROVIDERS } from './registry.js';
import type { BuiltInProviderId, ProviderModel } from './types.js';

export type BuiltInModelEntry = ProviderModel & { provider: BuiltInProviderId };

// Preserve published provider and model ordering independently of file names.
export const PROVIDER_IDS = (Object.keys(PROVIDERS) as BuiltInProviderId[]).sort(
  (a, b) => PROVIDERS[a].listOrder - PROVIDERS[b].listOrder,
);

export const BUILT_IN_MODELS: BuiltInModelEntry[] = PROVIDER_IDS.flatMap((provider) =>
  PROVIDERS[provider].models.map((model) => ({ ...model, provider })),
);

/** Resolve a model id or alias against the built-in registry. */
export function findBuiltInModel(idOrAlias: string): BuiltInModelEntry | undefined {
  return BUILT_IN_MODELS.find(
    (entry) => entry.id === idOrAlias || entry.aliases?.includes(idOrAlias),
  );
}
