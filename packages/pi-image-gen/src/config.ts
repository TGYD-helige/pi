import { loadPiSettings } from '@amaster.ai/pi-shared/settings';
import { sanitizeCapabilities } from './capabilities.js';
import { BUILT_IN_MODELS, findBuiltInModel, PROVIDER_IDS } from './models.js';
import type { ImageRegistry, PiImageTarget } from './pi-model.js';
import { isBuiltInProviderId, PROVIDERS } from './registry.js';
import type {
  ApiStyle,
  BuiltInProviderId,
  CustomImageModel,
  CustomImageProvider,
  ImageGenSettings,
  ImageModelCapabilities,
  ResolvedModel,
  ResolvedProvider,
} from './types.js';

const SETTINGS_KEY = 'pi-image-gen';

/**
 * Conservative capability fallback for custom models that declare partial
 * capabilities (or inherit by id) but leave fields unset: today's generic
 * contract — n up to 8, any sniffable format, the global byte ceiling.
 * Custom models with neither an explicit declaration nor a built-in id match
 * get NO capabilities at all (generic schema, no validation), so their
 * behavior is unchanged.
 */
const GENERIC_CAPABILITIES: ImageModelCapabilities = {
  nMax: 8,
  maxReferenceImages: 8,
  // Keep in sync with sniffMime's detectable set in image-input.ts.
  inputFormats: ['PNG', 'JPEG', 'GIF', 'WEBP', 'BMP', 'TIFF', 'HEIC', 'HEIF'],
  inputMaxBytes: 20 * 1024 * 1024,
};

/**
 * Filter inherited built-in sizing knobs to those the target adapter actually
 * forwards: only the `gemini` wire honors `aspectRatio`/`imageSize`, while all
 * other adapters forward `size` and ignore `aspectRatio`/`imageSize`.
 */
function adaptBuiltInCapabilitiesForApi(
  builtIn: ImageModelCapabilities,
  api: ApiStyle,
): ImageModelCapabilities {
  if (api === 'gemini') {
    const { sizes: _sizes, sizeRange: _sizeRange, ...rest } = builtIn;
    return rest;
  }
  const { aspectRatios: _aspectRatios, imageSizes: _imageSizes, ...rest } = builtIn;
  return rest;
}

/**
 * Resolve a custom model's capabilities: explicit per-field declarations win
 * (after a shape check — settings are a trust boundary), then the built-in
 * registry entry of the same id (filtered to sizing knobs the target adapter
 * honors), then the generic contract. Mirrors pi-video-gen's capability
 * inheritance for custom models.
 */
function inheritCapabilities(
  modelId: string,
  explicit: Partial<ImageModelCapabilities> | undefined,
  api: ApiStyle,
  owner: string,
): ImageModelCapabilities | undefined {
  const rawBuiltIn = findBuiltInModel(modelId)?.capabilities;
  const builtIn = rawBuiltIn ? adaptBuiltInCapabilitiesForApi(rawBuiltIn, api) : undefined;
  if (!builtIn && !explicit) return undefined;
  const merged: ImageModelCapabilities = { ...GENERIC_CAPABILITIES, ...builtIn };
  if (explicit) {
    const overrides = sanitizeCapabilities(explicit, owner);
    // A custom sizing contract replaces the inherited one, including an empty list.
    if (overrides.sizeRange) delete merged.sizes;
    if (overrides.sizes) delete merged.sizeRange;
    Object.assign(merged, overrides);
  }
  return merged;
}

export function loadImageGenSettings(cwd: string, projectTrusted = false): ImageGenSettings {
  return loadPiSettings<ImageGenSettings>(SETTINGS_KEY, {
    cwd,
    projectTrusted,
  });
}

function buildBuiltInProvider(id: BuiltInProviderId, settings: ImageGenSettings): ResolvedProvider {
  const definition = PROVIDERS[id];
  const override = settings.providers?.[id] ?? {};
  const apiKey = override.apiKey || process.env[definition.envVar];
  const provider: ResolvedProvider = {
    id,
    api: definition.api,
    envVar: definition.envVar,
    baseUrl: override.baseUrl || definition.baseUrl,
    name: definition.label,
    builtIn: true,
  };
  if (apiKey) provider.apiKey = apiKey;
  if (override.headers) provider.headers = override.headers;
  return provider;
}

function buildCustomProvider(name: string, raw: CustomImageProvider): ResolvedProvider | null {
  const api = raw.api;
  if (!api) return null;
  const baseUrl = raw.baseUrl || PROVIDERS[api]?.baseUrl;
  if (!baseUrl) return null;
  const provider: ResolvedProvider = {
    id: name,
    api,
    baseUrl,
    name: raw.name ?? name,
    builtIn: false,
  };
  const apiKey = raw.apiKey;
  if (apiKey) provider.apiKey = apiKey;
  if (raw.headers) provider.headers = raw.headers;
  return provider;
}

function customModels(
  raw: CustomImageProvider,
): Array<{ id: string; alias: string; capabilities?: Partial<ImageModelCapabilities> }> {
  const list = raw.models ?? [];
  return list.flatMap((entry) => {
    if (typeof entry === 'string') return [{ id: entry, alias: entry }];
    const m = entry as CustomImageModel;
    if (!m.id) return [];
    const out: { id: string; alias: string; capabilities?: Partial<ImageModelCapabilities> } = {
      id: m.id,
      alias: m.alias ?? m.id,
    };
    if (m.capabilities) out.capabilities = m.capabilities;
    return [out];
  });
}

type PluginResolution = ResolvedModel | { error: string };

// Explicit plugin routes take precedence over the managed Pi registry.
export function resolveConfiguredImage(
  modelOrAlias: string,
  settings: ImageGenSettings,
): PluginResolution | { providerKey: string; remoteId: string } {
  const requested = modelOrAlias.trim();
  if (!requested) return { error: 'Model id is empty.' };

  for (const [name, raw] of Object.entries(settings.customProviders ?? {})) {
    const provider = buildCustomProvider(name, raw);
    if (!provider) continue;
    for (const model of customModels(raw)) {
      if (model.alias === requested || model.id === requested) {
        const resolved: ResolvedModel = { provider, remoteId: model.id, requestedId: requested };
        const capabilities = inheritCapabilities(
          model.id,
          model.capabilities,
          provider.api,
          `customProviders.${name} model "${model.id}"`,
        );
        if (capabilities) resolved.capabilities = capabilities;
        return resolved;
      }
    }
  }

  // Split once: OpenRouter IDs often contain another slash.
  const slash = requested.indexOf('/');
  const providerKey = slash > 0 ? requested.slice(0, slash) : '';
  const remoteId = requested.slice(slash + 1);
  if (providerKey && remoteId) {
    const custom = settings.customProviders?.[providerKey];
    if (
      custom &&
      (!isBuiltInProviderId(providerKey) || PROVIDERS[providerKey].preserveCustomRoutes)
    ) {
      const provider = buildCustomProvider(providerKey, custom);
      if (provider) return { provider, remoteId, requestedId: requested };
      return { error: 'Invalid custom image provider configuration.' };
    }
    if (isBuiltInProviderId(providerKey) && settings.providers?.[providerKey]) {
      const provider = buildBuiltInProvider(providerKey, settings);
      const resolved: ResolvedModel = { provider, remoteId, requestedId: requested };
      const capabilities = findBuiltInModel(requested)?.capabilities;
      if (capabilities) resolved.capabilities = capabilities;
      return resolved;
    }
  }
  return { providerKey, remoteId };
}

export function resolveModel(modelOrAlias: string, settings: ImageGenSettings): PluginResolution;
export function resolveModel(
  modelOrAlias: string,
  settings: ImageGenSettings,
  registry: ImageRegistry | undefined,
): PluginResolution | PiImageTarget;
export function resolveModel(
  modelOrAlias: string,
  settings: ImageGenSettings,
  registry?: ImageRegistry,
): PluginResolution | PiImageTarget {
  const route = resolveConfiguredImage(modelOrAlias, settings);
  if (!('providerKey' in route)) return route;
  const { providerKey, remoteId } = route;
  const requested = modelOrAlias.trim();
  if (providerKey && remoteId) {
    if (
      typeof registry?.findOfType === 'function' &&
      typeof registry.generateImages === 'function'
    ) {
      const model = registry.findOfType('image', providerKey, remoteId);
      if (model) return { model, registry };
    }
  }

  const builtIn = findBuiltInModel(requested);
  if (builtIn) {
    const provider = buildBuiltInProvider(builtIn.provider, settings);
    if (provider.apiKey) {
      const resolved: ResolvedModel = {
        provider,
        remoteId: builtIn.remoteId ?? builtIn.id,
        requestedId: requested,
      };
      if (builtIn.capabilities) resolved.capabilities = builtIn.capabilities;
      return resolved;
    }
    // Built-in match without a configured API key — fall through so a
    // catch-all customProvider can still pick this up.
  }

  let missingKeyRoute: ResolvedModel | undefined;
  if (remoteId && isBuiltInProviderId(providerKey)) {
    const provider = buildBuiltInProvider(providerKey, settings);
    const route = { provider, remoteId, requestedId: requested };
    if (provider.apiKey || !PROVIDERS[providerKey].preserveCustomRoutes) return route;
    missingKeyRoute = route;
  }

  for (const [name, raw] of Object.entries(settings.customProviders ?? {})) {
    if (raw.models && raw.models.length > 0) continue;
    const provider = buildCustomProvider(name, raw);
    if (provider) {
      const resolved: ResolvedModel = { provider, remoteId: requested, requestedId: requested };
      if (builtIn?.capabilities) {
        resolved.capabilities = adaptBuiltInCapabilitiesForApi(builtIn.capabilities, provider.api);
      }
      return resolved;
    }
  }

  if (missingKeyRoute) return missingKeyRoute;
  return { error: unknownModelError(requested, settings) };
}

function unknownModelError(requested: string, settings: ImageGenSettings): string {
  const customNames = Object.keys(settings.customProviders ?? {});
  const lines = [`Unknown image model "${requested}".`];

  if (customNames.length > 0) {
    const explicit = customNames.filter((n) => {
      const m = settings.customProviders?.[n]?.models;
      return m && m.length > 0;
    });
    if (explicit.length > 0) {
      lines.push(
        `Configured customProviders with explicit model lists: ${explicit.join(', ')}. The requested id didn't match any of their entries.`,
      );
    }
    lines.push(
      `To accept any model id without listing it, omit the "models" field on a customProvider — that provider then becomes a catch-all.`,
    );
  }

  const builtInIds = listKnownModelIds();
  lines.push(
    `Built-in model ids: ${builtInIds.slice(0, 10).join(', ')}${builtInIds.length > 10 ? ', ...' : ''}.`,
  );
  return lines.join(' ');
}

export function listKnownModelIds(): string[] {
  return BUILT_IN_MODELS.flatMap((m) => [m.id, ...(m.aliases ?? [])]);
}

export type ConfiguredProvider = ResolvedProvider & {
  /** True for customProviders without an explicit `models` list — accepts any unknown id. */
  catchAll: boolean;
  /** Number of model entries explicitly declared. */
  modelCount: number;
};

export function listConfiguredProviders(settings: ImageGenSettings): ConfiguredProvider[] {
  const out: ConfiguredProvider[] = [];
  for (const id of PROVIDER_IDS) {
    const provider = buildBuiltInProvider(id, settings);
    if (provider.apiKey) out.push({ ...provider, catchAll: false, modelCount: 0 });
  }
  for (const [name, raw] of Object.entries(settings.customProviders ?? {})) {
    const provider = buildCustomProvider(name, raw);
    if (provider) {
      const modelCount = raw.models?.length ?? 0;
      out.push({ ...provider, catchAll: modelCount === 0, modelCount });
    }
  }
  return out;
}
