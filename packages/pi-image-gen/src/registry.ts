import * as modules from './registry.generated.js';
import type { ApiStyle, BuiltInProviderId, ImageProviderAdapter, ProviderModel } from './types.js';

interface ImageProvider {
  readonly label: string;
  readonly baseUrl: string;
  readonly api: ApiStyle;
  readonly envVar: string;
  readonly models: readonly ProviderModel[];
  readonly adapter: ImageProviderAdapter;
  readonly listOrder: number;
  /** Keep custom prefix and catch-all routes that predate this built-in. */
  readonly preserveCustomRoutes?: true;
}

export const PROVIDERS: Readonly<Record<BuiltInProviderId, ImageProvider>> = modules;

export function isBuiltInProviderId(value: string): value is BuiltInProviderId {
  return Object.hasOwn(PROVIDERS, value);
}
