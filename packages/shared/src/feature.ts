import type {
  Api,
  AssistantMessageEventStream,
  Context,
  ImageContent,
  JsonValue,
  Model,
  SimpleStreamOptions,
  TextContent,
} from '@earendil-works/pi-ai';

/** Only the services shared features use. Optional capabilities must be checked. */
export interface FeatureServices {
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  getAllTools(): ReadonlyArray<{ name: string; description: string; parameters: unknown }>;
  /** Select the snapshot partition before reading or updating a replaceable entry. */
  selectSnapshot?(type: string, partition: string): void;
  appendEntry(type: string, data: unknown): void;
  sendUserMessage(text: string, options?: { deliverAs: 'followUp' }): void | Promise<void>;
  events: {
    emit(name: string, data: unknown): void;
    on(name: string, listener: (data: unknown) => void): () => void;
  };
  exec(
    command: string,
    args: string[],
    options: { cwd: string; signal: AbortSignal; timeout: number },
  ): Promise<{ stdout: string; stderr: string; code: number }>;
  getFlag?(name: string): string | boolean | undefined;
  correlationEnvironment: NodeJS.ProcessEnv;
  errorHost?: object;
  commandsAsTools?: boolean;
  /** Preserve CLI warnings for invalid commands. A tool needs an explicit failure. */
  commandFailureLevel: 'warning' | 'error';
  setPayloadCapture?(enabled: boolean): void;
  retainWhile?(active: () => boolean): void;
}

export interface FeatureCommand<C> {
  description: string;
  handler(args: string, context: C): Promise<void>;
  getArgumentCompletions?(prefix: string): Array<{ label: string; value: string }> | null;
}

type FeatureModel = Model<Api>;
type Entry = {
  type: string;
  customType?: string;
  data?: unknown;
  message?: { role: string };
  id?: string;
};
export interface FeatureContext {
  cwd: string;
  signal?: AbortSignal | undefined;
  hasUI: boolean;
  isProjectTrusted?(): boolean;
  getSystemPrompt?(): string;
  thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined;
  model: FeatureModel | undefined;
  modelRegistry: {
    find(provider: string, id: string): FeatureModel | undefined;
    getAll(): readonly FeatureModel[];
    getApiKeyForProvider?(provider: string): Promise<string | undefined>;
    getApiKeyAndHeaders(model: FeatureModel): Promise<{
      ok: boolean;
      apiKey?: string;
      headers?: NonNullable<SimpleStreamOptions['headers']>;
    }>;
    streamSimple?(
      model: FeatureModel,
      context: Context,
      options?: SimpleStreamOptions,
    ): AssistantMessageEventStream;
  };
  sessionManager: {
    getSessionId(): string;
    getSessionDir(): string | undefined;
    getEntries(): Entry[];
    getBranch(): Entry[];
    getLeafId(): string | null | undefined;
  };
  /** Plugin authors of inputs placed in this run, as reported by the host. */
  inputPlugins?: readonly string[];
  requestApproval?(
    prompt: string,
    signature: string,
    session: boolean,
  ): 'once' | 'session' | undefined;
  ui: {
    notify(text: string, level?: 'info' | 'warning' | 'error'): void;
    setStatus(key: string, text: string | undefined): void;
    confirm?(
      title: string,
      message: string,
      options?: {
        signal?: AbortSignal;
        /** Inert command arguments to check via Roam tool hooks before allowing any writes. */
        policyChecks?: string[];
      },
    ): Promise<boolean>;
    select?(title: string, options: string[]): Promise<string | undefined>;
  };
}
type Media = TextContent | ImageContent;
export type FeatureToolResult = {
  content: Media[];
  details: unknown;
  structuredContent?: JsonValue;
  isError?: boolean;
};
export interface FeatureTool<Args = unknown> {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  prepareLoadout?(loadout: {
    declared: readonly { name: string }[];
  }): { hiddenDeclarations: string[] } | undefined;
  exposure?: 'direct' | 'deferred' | 'model-only';
  namespace?: { name: string; aliases?: string[]; description: string };
  executionMode?: 'sequential' | 'parallel';
  parameters: object;
  outputSchema?: object;
  execute(
    call: string,
    args: Args,
    signal: AbortSignal | undefined,
    update: ((result: FeatureToolResult) => void) | undefined,
    context: FeatureContext,
  ): Promise<FeatureToolResult>;
}
type Summary = { summary?: string; usage?: unknown };
type Execution = { toolName: string; toolCallId: string; parentToolCallId?: string };
export interface FeatureEvents {
  session_start: unknown;
  session_shutdown: unknown;
  resources_discover: unknown;
  session_before_compact: unknown;
  session_before_tree: unknown;
  session_compact: { compactionEntry: Summary; headMarker?: number };
  session_compact_failed: { aborted: boolean; errorMessage?: string };
  session_tree: { summaryEntry?: Summary };
  input: { text: string; images?: ImageContent[]; streamingBehavior?: 'steer' | 'followUp' };
  before_agent_start: { systemPrompt: string } & (
    | { messageType: 'user'; prompt: string; images?: ImageContent[] }
    | { messageType: 'custom'; message: { content: string | Media[] } }
  );
  agent_start: unknown;
  agent_end: { messages: unknown[] };
  agent_before_settle: { outcome: string };
  agent_settled: { aborted: boolean };
  turn_start: { timestamp: number };
  turn_end: {
    turnIndex: number;
    message: { role: string };
    toolResults: { toolName: string; isError: boolean }[];
  };
  context: { messages: unknown[] };
  context_with_system: { messages: unknown[] };
  tool_execution_start: Execution & { args: unknown };
  tool_execution_end: Execution & {
    result: { content: unknown; details?: unknown };
    isError: boolean;
    durationMs?: number;
  };
  tool_call: Execution & { input: Record<string, unknown> };
  user_bash: { command: string; cwd: string; excludeFromContext: boolean };
  tool_result: { usage?: unknown; toolCallId: string };
  before_provider_request: { payload: unknown };
  before_provider_headers: { headers: unknown };
  after_provider_response: { headers: Record<string, string>; status: number };
  provider_stream_event: { data: unknown };
  message_update: { message: unknown; assistantMessageEvent: unknown };
  message_end: { message: unknown };
  model_select: unknown;
}
export interface FeatureReply {
  block?: boolean;
  reason?: string;
  action?: string;
  text?: string;
  images?: ImageContent[];
  systemPrompt?: string;
  message?: { content: string };
  skillPaths?: string[];
  result?: { output: string; exitCode: number; cancelled: boolean; truncated: boolean };
}
export type FeatureOutcome = FeatureReply | void;
export interface FeatureHost extends FeatureServices {
  listen<K extends keyof FeatureEvents>(
    name: K,
    handler: (
      event: FeatureEvents[K] & { type: K },
      context: FeatureContext,
    ) => FeatureOutcome | Promise<FeatureOutcome>,
  ): void;
  command(name: string, command: FeatureCommand<FeatureContext>): void;
  tool(definition: FeatureTool): void;
}

/** Capabilities requested by a package. Omitted capabilities are off. */
export interface RoamProfile {
  images?: boolean;
  /** true for lifecycle access, or the only tool that needs a model catalog. */
  models?: true | string;
  producers?: string[];
  selectModel?: boolean;
  sessionWorker?: boolean;
  background?: true | 'submit';
  approval?: true | string;
  authorize?: boolean;
  commandPolicies?: string[];
  skills?: boolean;
  /** Only the index crosses Work. Text is supplied by the installed plugin. */
  warnings?: [prefix: string, diagnostic: string][];
  history?: 'text' | 'turns' | 'all';
  continuation?: boolean;
  compaction?: boolean;
  documents?: boolean;
  persist?: boolean;
  trackWrites?: string[];
  sessionFiles?: boolean;
  archive?: string;
  external?: string[];
  observe?: string;
}

/** Authors from the durable run and user messages, keyed by message timestamp. */
export interface InputSources {
  plugins: string[];
  history: [number, string][];
}

/** Extra services for Work-specific feature entries. */
export interface WorkHost extends FeatureHost {
  trackInputPlugins?: boolean;
  /** Omit value to read a conversation document, pass null to retire it. */
  document?(
    request: { key: string; value?: Record<string, unknown> | null },
    signal: AbortSignal,
  ): Promise<Record<string, unknown> | undefined>;
  sessionId: string;
  modelContext(
    signal: AbortSignal,
  ): Promise<{ model: FeatureModel | undefined; registry: FeatureContext['modelRegistry'] }>;
  onHistory(
    callback: (messages: unknown[], model: FeatureModel, sources?: InputSources) => void,
  ): void;
}
