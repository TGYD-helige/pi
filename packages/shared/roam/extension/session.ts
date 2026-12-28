import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { open, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@earendil-works/pi-roam/v1';
import type { ImageContent, JsonObject, Message, Models } from '@earendil-works/pi-roam/v1/worker';
import { truncateUtf8Bytes } from './agent-error.ts';
import { createApprovals } from './approval.ts';
import type {
  FeatureCommand,
  FeatureContext,
  FeatureTool,
  InputSources,
  WorkHost,
} from './contracts.ts';
import { failureResult } from './failure.ts';
import { id, profile } from './identity.ts';
import { createListeners } from './listeners.ts';
import { sessionStore } from './persistence.ts';
import { commandOperation } from './policies.ts';

type Tool = FeatureTool<JsonObject>;
type Command = FeatureCommand<FeatureContext>;
async function skills(paths: string[], signal: AbortSignal) {
  const lines: string[] = [];
  for (const path of paths) {
    const dir = await opendir(path).catch(() => undefined);
    if (!dir) continue;
    let count = 0;
    for await (const entry of dir) {
      signal.throwIfAborted();
      if (++count > 128) break;
      if (!entry.isDirectory()) continue;
      const file = join(path, entry.name, 'SKILL.md');
      const handle = await open(file, 'r').catch(() => undefined);
      if (!handle) continue;
      try {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096));
        const description =
          buffer.toString('utf8', 0, bytesRead).match(/^description:\s*(.+)$/m)?.[1] ?? '';
        lines.push(`${entry.name} — ${description.slice(0, 256)} (${file})`);
      } finally {
        await handle.close();
      }
    }
  }
  return lines.join('\n').slice(0, 16000);
}

function exec(
  command: string,
  args: string[],
  options: { cwd: string; signal: AbortSignal; timeout: number },
) {
  return new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) =>
    // Allow JSON records to reach tool-level compaction. Bound each stream to 1 MiB.
    execFile(command, args, { ...options, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') reject(error);
      else resolve({ stdout, stderr, code: typeof error?.code === 'number' ? error.code : 0 });
    }),
  );
}

// A conversation owns the feature state. Model lookup and requests always use
// the catalog granted to the current Roam task, including virtual providers.
export function createSession(
  cwd: string,
  key: string,
  submit: (text: string) => Promise<void>,
  home: string,
  registerFeature: (host: WorkHost) => void,
  wrapCommand: (execute: Tool['execute']) => Tool['execute'],
  warn: (index: number) => void,
  loadModels?: (signal: AbortSignal) => Promise<void>,
) {
  const lifetime = new AbortController();
  const events = new EventEmitter();
  const sessionId = `roam-${createHash('sha256').update(key).digest('hex')}`;
  const store = sessionStore(home, id, sessionId, cwd, !!profile.persist, profile.archive);
  const { entries } = store;
  let inputPlugins: string[] | undefined;
  let historyListener: Parameters<WorkHost['onHistory']>[0] | undefined;
  const handlers = createListeners();
  const definitions = new Map<string, Tool>();
  const active = new Set<string>();
  let published: Tool[] | undefined;
  const approvals = createApprovals();
  const commands = new Map<string, Command>();
  let models: Models | undefined;
  let currentModel: ReturnType<Models['getModel']>;
  let next: string | undefined;
  let messages: Message[] = [];
  let pendingTurn: Message | undefined;
  const writes: { toolName: string; isError: boolean }[] = [];
  const registry = {
    find: (provider: string, model: string) => models?.getModel(provider, model),
    getAll: () => models?.getModels() ?? [],
    // Models resolves auth at request time. Never copy provider secrets into tool arguments.
    getApiKeyAndHeaders: async () => ({ ok: !!models }),
    streamSimple: (...args: Parameters<Models['streamSimple']>) => {
      if (!models) throw Error('No Roam model catalog');
      return models.streamSimple(...args);
    },
  };
  let startupWarnings: Set<number> | undefined = new Set();
  const context = (
    signal: AbortSignal,
    notify: FeatureContext['ui']['notify'] = (text, level) => {
      if (level !== 'warning' && level !== 'error') return;
      const index = profile.warnings?.findIndex(([prefix]) => text.startsWith(prefix)) ?? -1;
      if (startupWarnings?.has(index)) return;
      startupWarnings?.add(index);
      warn(index);
    },
  ): FeatureContext => ({
    ...(inputPlugins && { inputPlugins }),
    cwd,
    signal,
    isProjectTrusted: () => false,
    modelRegistry: registry,
    model: currentModel,
    hasUI: false,
    ui: { notify, setStatus: () => {} },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionDir: () => undefined,
      // An archive cannot reference a snapshot that may be replaced.
      getLeafId: () => (profile.archive ? undefined : entries.at(-1)?.id),
      getEntries: () => entries,
      getBranch: () => [...entries, ...messages.map((message) => ({ type: 'message', message }))],
    },
  });
  let capturePayloads = false;
  let retain = () => false;
  const host: WorkHost = {
    setPayloadCapture(enabled) {
      capturePayloads = enabled;
    },
    retainWhile(active: () => boolean) {
      retain = active;
    },
    async modelContext(signal) {
      if (!registry.getAll().length) await loadModels?.(signal);
      signal.throwIfAborted();
      return { registry, model: currentModel };
    },
    onHistory(callback: NonNullable<typeof historyListener>) {
      historyListener = callback;
    },
    sessionId,
    tool(tool: Tool) {
      published = undefined;
      definitions.set(tool.name, tool);
      active.add(tool.name);
    },
    listen: handlers.listen,
    command(name: string, command: Command) {
      published = undefined;
      commands.set(name, command);
    },
    getActiveTools: () => [...active],
    getAllTools: () => [...definitions.values()],
    setActiveTools(names: string[]) {
      published = undefined;
      active.clear();
      for (const name of names) active.add(name);
    },
    selectSnapshot: store.selectSnapshot,
    appendEntry: store.appendEntry,
    sendUserMessage(text: string, options?: { deliverAs?: 'followUp' }) {
      if (profile.background === 'submit') return submit(text);
      // A command is already running inside a generation. Only an explicit
      // follow-up may request another generation after evaluation.
      if (profile.continuation && options?.deliverAs === 'followUp') next = text;
    },
    events: {
      emit: events.emit.bind(events),
      on(name: string, fn: (data: unknown) => void) {
        events.on(name, fn);
        return () => events.off(name, fn);
      },
    },
    exec,
    correlationEnvironment: {},
    commandsAsTools: true,
    commandFailureLevel: 'error',
  };
  registerFeature(host);
  const signalFor = (ctx: Context) =>
    ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, lifetime.signal]) : lifetime.signal;
  async function emit(type: string, data: object, ctx?: Context) {
    const signal = ctx ? signalFor(ctx) : lifetime.signal;
    if (type !== 'session_shutdown') signal.throwIfAborted();
    if (type === 'auxiliary' && profile.observe) {
      events.emit(profile.observe, data);
      return {};
    }
    return handlers.emit(type, data, context(signal));
  }
  const tools = () => {
    if (published) return published;
    const items = [...definitions.values()].filter((t) => active.has(t.name));
    for (const [command, def] of commands) {
      const name = command.replaceAll('-', '_');
      if (definitions.has(name)) continue;
      items.push({
        name,
        label: command,
        description: def.description,
        parameters: {
          type: 'object',
          properties: { args: { type: 'string' } },
          additionalProperties: false,
        },
        execute: wrapCommand(async (_call, args, _signal, _update, toolContext) => {
          let notice = '';
          let isError = false;
          const notify = (text: string, level?: string) => {
            if (level === 'error') isError = true;
            if (notice.length < 51200)
              notice += (notice ? '\n' : '') + text.slice(0, 51200 - notice.length);
          };
          await def.handler(String(args.args ?? ''), {
            ...toolContext,
            ui: { ...toolContext.ui, notify },
          });
          if (isError) return { ...failureResult(notice, true), details: undefined };
          return {
            details: undefined,
            content: [
              { type: 'text', text: truncateUtf8Bytes(notice, 51200) || 'Command completed.' },
            ],
          };
        }),
      });
    }
    published = items;
    return items;
  };
  return {
    get closed() {
      return lifetime.signal.aborted;
    },
    async close() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      try {
        await emit('session_shutdown', { reason: 'quit' });
      } finally {
        store.close();
        events.removeAllListeners();
      }
    },
    async start(ctx: Context) {
      await store.restore();
      await emit('session_start', { reason: 'startup' }, ctx);
      const resources = await emit('resources_discover', {}, ctx);
      const paths = resources.skillPaths ?? [];
      // The bootstrap removes its bundled skills when this process exits.
      const disposable =
        profile.skills &&
        !retain() &&
        !paths.includes(fileURLToPath(new URL('../../skills', import.meta.url))) &&
        handlers
          .names()
          .every((name) =>
            ['session_start', 'resources_discover', 'session_shutdown'].includes(name),
          );
      startupWarnings = undefined;
      return { skills: await skills(paths, signalFor(ctx)), disposable };
    },
    retained: () => approvals.pending() || retain(),
    hooks: () => {
      const names = handlers.names();
      if (historyListener) names.push('history');
      if (host.trackInputPlugins) names.push('input_plugins');
      return names;
    },
    get capturePayloads() {
      return capturePayloads;
    },
    tools,
    emit,
    async authorize(
      data: object,
      approved: { digest: string; session: boolean } | null,
      ctx: Context,
    ) {
      const signal = signalFor(ctx);
      signal.throwIfAborted();
      let challenge: { prompt: string; digest: string; session: boolean } | undefined;
      const requestApproval = (prompt: string, signature: string, session: boolean) => {
        const digest = createHash('sha256').update(signature).digest('hex');
        if (approved?.digest === digest) return approved.session && session ? 'session' : 'once';
        challenge = { prompt, digest, session };
        return undefined;
      };
      const result = await handlers.emit('tool_call', data, {
        ...context(signal),
        hasUI: true,
        ...('inputPlugins' in data && Array.isArray(data.inputPlugins)
          ? { inputPlugins: data.inputPlugins }
          : {}),
        requestApproval,
      });
      return { challenge, block: result?.block, reason: result?.reason };
    },
    has: handlers.has,
    useModels(value: Models) {
      models = value;
    },
    async selectModel(model: typeof currentModel | null, ctx: Context) {
      const previous = currentModel;
      currentModel = model ?? undefined;
      if (model && (model.id !== previous?.id || model.provider !== previous?.provider))
        await emit('model_select', { model, previousModel: previous, source: 'set' }, ctx);
    },
    resume(call: string, token: string, allow: boolean, ctx: Context) {
      return approvals.resume(call, token, allow, signalFor(ctx));
    },
    async execute(tool: Tool, call: string, args: JsonObject, ctx: Context) {
      const signal = signalFor(ctx);
      signal.throwIfAborted();
      const recordWrite = () => {
        if (!profile.trackWrites || writes.length >= 32) return;
        const name =
          commandOperation(`${id.replaceAll('-', '_')}__tools__${tool.name}`, args.args)
            ?.toolName ?? tool.name;
        if (profile.trackWrites.includes(name)) writes.push({ toolName: name, isError: false });
      };
      if (profile.approval === true || profile.approval === tool.name) {
        return approvals.execute(tool, call, args, signal, context(signal), recordWrite);
      }
      const run = () => tool.execute(call, args, signal, undefined, context(signal));
      const result = await (tool.executionMode === 'sequential'
        ? approvals.sequential(signal, run)
        : run());
      if (!result.isError) recordWrite();
      return result;
    },
    async input(
      text: string,
      images: ImageContent[] | undefined,
      history: Message[],
      ctx: Context,
      sources?: InputSources,
    ) {
      messages = history;
      inputPlugins = sources?.plugins;
      if (currentModel) historyListener?.(messages.slice(), currentModel, sources);
      const input = await emit('input', { text, images, source: 'rpc' }, ctx);
      const start = await emit(
        'before_agent_start',
        {
          messageType: 'user',
          prompt: input.text ?? text,
          images: input.images ?? images,
          systemPrompt: '',
        },
        ctx,
      );
      await emit('agent_start', {}, ctx);
      await emit('context_with_system', { messages }, ctx);
      await emit('turn_start', { turnIndex: 0, timestamp: Date.now() }, ctx);
      return { input, prompt: start.systemPrompt, extra: start.message?.content };
    },
    async response(message: Message, ctx: Context) {
      if (messages.length >= 4096) messages.shift();
      messages.push(message);
      await emit('message_end', { message }, ctx);
      if (
        handlers.has('turn_end') &&
        message.role === 'assistant' &&
        message.stopReason === 'toolUse'
      ) {
        pendingTurn = message;
        return;
      }
      await emit(
        'turn_end',
        { turnIndex: messages.length - 1, message, toolResults: writes.splice(0) },
        ctx,
      );
    },
    async afterTools(ctx: Context) {
      if (!pendingTurn) return;
      const message = pendingTurn;
      pendingTurn = undefined;
      await emit(
        'turn_end',
        { turnIndex: messages.length - 1, message, toolResults: writes.splice(0) },
        ctx,
      );
    },
    async provider(model: NonNullable<typeof currentModel>, payload: unknown, ctx: Context) {
      currentModel = model;
      await emit('before_provider_request', { payload }, ctx);
    },
    async end(
      ctx: Context,
      outcome: 'aborted' | 'completed' | 'error' = 'completed',
      run = messages,
    ) {
      await emit('agent_end', { messages: run }, ctx);
      await emit('agent_before_settle', { outcome }, ctx);
      await emit('agent_settled', { messages: run, aborted: outcome === 'aborted' }, ctx);
      const result = next;
      next = undefined;
      return result;
    },
  };
}
