/**
 * Configuration types for pi-memory-mem0.
 */

export type Mem0Mode = 'platform' | 'embedded' | 'self-hosted';
export type Mem0MemoryMode = 'hybrid' | 'active' | 'passive';
export type Mem0RecallFrequency = 'user-input' | 'session';
export type MemoryUserIdScope = 'project' | 'exact';

export interface Mem0ExtensionConfig {
  /** Mem0 Cloud, in-process OSS, or a remote OSS server. Default: "platform". */
  mode?: Mem0Mode;

  /**
   * Memory behavior: "passive" = automatic capture + recall injection only,
   * "active" = LLM-callable mem0_memory tool only, "hybrid" = both.
   * Default: "hybrid".
   */
  memoryMode?: Mem0MemoryMode;

  /** Override automatic turn capture from memoryMode. */
  autoCapture?: boolean;
  /** Override automatic recall injection from memoryMode. */
  autoRecall?: boolean;
  /** Override mem0_memory tool registration from memoryMode. */
  toolEnabled?: boolean;
  /** Automatic recall cadence. Default: "user-input". */
  recallFrequency?: Mem0RecallFrequency;

  // ── Remote modes ─────────────────────────────────────────────────────────
  /** Mem0 API key. Supports ${MEM0_API_KEY}. */
  apiKey?: string;
  /** Platform override or required self-hosted OSS server URL. */
  baseUrl?: string;
  /** Remote request timeout in milliseconds. Default: 30000. */
  requestTimeoutMs?: number;

  // ── Embedded mode ───────────────────────────────────────────────────────
  oss?: {
    /** Additional Mem0 fact-extraction instructions. */
    customInstructions?: string;
    embedder?: { provider: string; config?: Record<string, unknown> };
    llm?: {
      provider: string;
      config?: Record<string, unknown> & {
        /** Extra fields for OpenAI-compatible extraction and chat requests. */
        extraBody?: Record<string, unknown>;
      };
    };
    vectorStore?: { provider: string; config?: Record<string, unknown> };
    /** Mem0 OSS history store config. Default: sqlite at <home>/memories/mem0-history.db */
    historyStore?: { provider: string; config?: Record<string, unknown> };
    /** Shortcut for sqlite history DB path. Default: <home>/memories/mem0-history.db */
    historyDbPath?: string;
    disableHistory?: boolean;
  };

  // ── Shared ──────────────────────────────────────────────────────────────
  /** User identifier for memory scoping. Supports ${USER}. */
  userId?: string;
  /** Optional agent identifier for memory scoping. Supports environment interpolation. */
  agentId?: string;
  /** Append a cwd hash (default) or use userId verbatim. */
  userIdScope?: MemoryUserIdScope;
  /** Max results for automatic recall and mem0_memory search. Must be an integer greater than 0. Default: 5 */
  topK?: number;

  /**
   * When true (default), embedded mode will attempt to resolve API keys from
   * pi's model registry instead of requiring separate env vars.
   * Falls back to OPENAI_API_KEY / DEEPSEEK_API_KEY env vars if registry lookup fails.
   */
  useRegistryKeys?: boolean;
}

export interface MemoryItem {
  id: string;
  memory: string;
  score?: number | undefined;
  user_id?: string | undefined;
  agent_id?: string | undefined;
  run_id?: string | undefined;
  expiration_date?: string | undefined;
  metadata?: Record<string, string> | undefined;
  created_at?: string | undefined;
  updated_at?: string | undefined;
}

export interface AddResult {
  status?: string;
  event_id?: string;
  results?: Array<{ id: string; memory: string; event: string }>;
}

export const metadataKeys = ['category', 'issue_id', 'project_id', 'source'];
