/** Built-in provider identifiers. */
export type BuiltInProviderId =
  | 'cloudflare'
  | 'parallel'
  | 'keenable'
  | 'tinyfish'
  | 'searchapi'
  | 'tavily'
  | 'brave'
  | 'firecrawl'
  | 'kimi'
  | 'mimo'
  | 'zai'
  | 'gemini'
  | 'perplexity'
  | 'deepseek'
  | 'openrouter'
  | 'xai'
  | 'openai'
  | 'anthropic'
  | 'dashscope'
  | 'unsplash'
  | 'you';

// ─── Settings ────────────────────────────────────────────────────────────────

export interface ProviderConfig {
  /** Kimi search API. Formula is available for legacy gateways. */
  searchMode?: 'basic' | 'pro' | 'formula';
  accountId?: string;
  gatewayId?: string;
  searchProvider?: 'ceramic' | 'exa' | 'linkup';
  byokAlias?: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  headers?: Record<string, string>;
}

export interface SummaryModelConfig {
  provider: string;
  model: string;
}

export interface SearchConfig {
  provider?: BuiltInProviderId;
}

export interface FetchConfig {
  provider?: BuiltInProviderId;
  summary?: SummaryModelConfig;
}

export interface ImageSearchConfig {
  cookies?: Record<string, string>;
  provider?: BuiltInProviderId;
}

export interface WebToolSettings {
  /** Request timeout in milliseconds (default varies by provider: 30s-5min). */
  timeoutMs?: number;
  /** Search tool config. */
  search?: SearchConfig;
  /** Fetch tool config. */
  fetch?: FetchConfig;
  /** Image search tool config. */
  imageSearch?: ImageSearchConfig;
  /** Per-provider config. */
  providers?: Partial<Record<BuiltInProviderId, ProviderConfig>>;
}
