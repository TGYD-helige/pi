import { loadPiSettings } from '@amaster.ai/pi-shared/settings';
import type { ResolvedProvider } from './providers/index.js';
import type { BuiltInProviderId, WebToolSettings } from './types.js';

const SETTINGS_KEY = 'pi-web-access';

// ─── Built-in defaults ───────────────────────────────────────────────────────

type ProviderDefaults = (
  | { keyEnv: string; keyless?: false }
  | { keyEnv?: string; keyless: true }
) & {
  baseUrl: string;
  model?: string;
  timeoutMs?: number;
};

export const providerDefaults: Record<BuiltInProviderId, ProviderDefaults> = {
  cloudflare: { baseUrl: 'https://api.cloudflare.com/client/v4', keyEnv: 'CLOUDFLARE_API_TOKEN' },
  parallel: { baseUrl: 'https://search.parallel.ai/mcp', keyless: true },
  keenable: { baseUrl: 'https://api.keenable.ai', keyEnv: 'KEENABLE_API_KEY', keyless: true },
  tinyfish: { baseUrl: 'https://api.search.tinyfish.ai', keyEnv: 'TINYFISH_API_KEY' },
  searchapi: { baseUrl: 'https://www.searchapi.io/api/v1', keyEnv: 'SEARCHAPI_API_KEY' },
  tavily: { baseUrl: 'https://api.tavily.com', keyEnv: 'TAVILY_API_KEY' },
  brave: { baseUrl: 'https://api.search.brave.com', keyEnv: 'BRAVE_API_KEY' },
  firecrawl: {
    baseUrl: 'https://api.firecrawl.dev',
    keyEnv: 'FIRECRAWL_API_KEY',
    timeoutMs: 60_000,
  },
  kimi: {
    baseUrl: 'https://api.moonshot.cn/v1',
    keyEnv: 'MOONSHOT_API_KEY',
    model: 'kimi-k3',
    timeoutMs: 60_000,
  },
  mimo: {
    baseUrl: 'https://api.xiaomimimo.com/v1',
    keyEnv: 'MIMO_API_KEY',
    model: 'mimo-v2.5-pro',
    timeoutMs: 60_000,
  },
  zai: { baseUrl: 'https://api.z.ai', keyEnv: 'ZAI_API_KEY' },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    keyEnv: 'GEMINI_API_KEY',
    model: 'gemini-2.5-flash',
    timeoutMs: 60_000,
  },
  perplexity: {
    baseUrl: 'https://api.perplexity.ai',
    keyEnv: 'PERPLEXITY_API_KEY',
    model: 'openai/gpt-5.5',
    timeoutMs: 60_000,
  },
  deepseek: { baseUrl: 'https://api.deepseek.com', keyEnv: 'DEEPSEEK_API_KEY' },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    keyEnv: 'OPENROUTER_API_KEY',
    timeoutMs: 60_000,
  },
  xai: {
    baseUrl: 'https://api.x.ai/v1',
    keyEnv: 'XAI_API_KEY',
    model: 'grok-4.3',
    timeoutMs: 60_000,
  },
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    keyEnv: 'OPENAI_API_KEY',
    model: 'gpt-5.5',
    timeoutMs: 60_000,
  },
  anthropic: {
    baseUrl: 'https://api.anthropic.com/v1',
    keyEnv: 'ANTHROPIC_API_KEY',
    model: 'claude-sonnet-4-6',
    timeoutMs: 60_000,
  },
  dashscope: {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    keyEnv: 'DASHSCOPE_API_KEY',
    model: 'qwen3.8-flash',
    timeoutMs: 5 * 60_000,
  },
  unsplash: { baseUrl: 'https://api.unsplash.com', keyEnv: 'UNSPLASH_ACCESS_KEY' },
  you: { baseUrl: 'https://ydc-index.io', keyEnv: 'YDC_API_KEY' },
};

// ─── Settings loading ────────────────────────────────────────────────────────

export function loadWebToolSettings(cwd: string, projectTrusted = false): WebToolSettings {
  return loadPiSettings<WebToolSettings>(SETTINGS_KEY, {
    cwd,
    projectTrusted,
  });
}

// ─── Provider resolution ─────────────────────────────────────────────────────

const PROVIDER_IDS = new Set<string>(Object.keys(providerDefaults));

function isBuiltInProviderId(value: string): value is BuiltInProviderId {
  return PROVIDER_IDS.has(value);
}

export function resolveProvider(
  name: string,
  settings: WebToolSettings,
): ResolvedProvider | { error: string } {
  const requested = name.trim();
  if (!requested) return { error: 'Provider name is empty.' };

  if (!isBuiltInProviderId(requested)) {
    return { error: `Unknown provider "${requested}". Available: ${[...PROVIDER_IDS].join(', ')}` };
  }

  const config = settings.providers?.[requested] ?? {};
  const defaults = providerDefaults[requested];
  const environmentVariable = defaults.keyEnv;
  const apiKey =
    config.apiKey || (environmentVariable ? process.env[environmentVariable] : undefined);
  const baseUrl = config.baseUrl || defaults.baseUrl;

  const provider: ResolvedProvider = {
    id: requested,
    baseUrl,
  };
  if (requested === 'kimi') provider.searchMode = config.searchMode ?? 'basic';
  if (requested === 'cloudflare') {
    provider.accountId = config.accountId || process.env.CLOUDFLARE_ACCOUNT_ID || '';
    provider.gatewayId = config.gatewayId ?? 'default';
    provider.searchProvider = config.searchProvider ?? 'ceramic';
    if (config.byokAlias !== undefined) provider.byokAlias = config.byokAlias;
  }
  if (apiKey) provider.apiKey = apiKey;
  if (config.headers) provider.headers = config.headers;
  const model = config.model ?? defaults.model;
  if (model) provider.model = model;
  if (settings.timeoutMs) provider.timeoutMs = settings.timeoutMs;
  return provider;
}

const ALL_SEARCH_PROVIDER_IDS: BuiltInProviderId[] = [
  'tavily',
  'brave',
  'firecrawl',
  'kimi',
  'mimo',
  'zai',
  'gemini',
  'perplexity',
  'deepseek',
  'dashscope',
  'you',
  'cloudflare',
];

/**
 * Resolve the search provider from settings.
 * Uses search.provider if set, otherwise picks the first provider with an API key.
 */
export function resolveSearchProvider(
  settings: WebToolSettings,
): ResolvedProvider | { error: string } {
  if (settings.search?.provider) {
    return resolveProvider(settings.search.provider, settings);
  }
  for (const id of ALL_SEARCH_PROVIDER_IDS) {
    const resolved = resolveProvider(id, settings);
    if (!('error' in resolved) && resolved.apiKey && (id !== 'cloudflare' || resolved.accountId))
      return resolved;
  }
  return {
    error:
      'No search provider configured. Set search.provider or configure a provider with an API key.',
  };
}

/**
 * Resolve the fetch provider from settings.
 * Uses fetch.provider if set, otherwise falls back to local.
 */
export function resolveFetchProvider(settings: WebToolSettings): ResolvedProvider | null {
  if (!settings.fetch?.provider) return null;
  const resolved = resolveProvider(settings.fetch.provider, settings);
  if ('error' in resolved || !resolved.apiKey) return null;
  return resolved;
}

const ALL_IMAGE_SEARCH_PROVIDER_IDS: BuiltInProviderId[] = ['dashscope', 'unsplash', 'deepseek'];

/**
 * Resolve the image search provider from settings.
 * Uses imageSearch.provider if set, otherwise picks the first provider with an API key.
 */
export function resolveImageSearchProvider(
  settings: WebToolSettings,
): ResolvedProvider | { error: string } {
  if (settings.imageSearch?.provider) {
    if (!ALL_IMAGE_SEARCH_PROVIDER_IDS.includes(settings.imageSearch.provider)) {
      return {
        error: `Provider "${settings.imageSearch.provider}" does not support image_search.`,
      };
    }
    return resolveProvider(settings.imageSearch.provider, settings);
  }
  for (const id of ALL_IMAGE_SEARCH_PROVIDER_IDS) {
    const resolved = resolveProvider(id, settings);
    if (!('error' in resolved) && resolved.apiKey) return resolved;
  }
  return {
    error:
      'No image search provider configured. Set imageSearch.provider or configure a provider with an API key.',
  };
}
