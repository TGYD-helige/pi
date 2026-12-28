import {
  awaitWithContext,
  BACKGROUND_CONTEXT,
  type Context,
  type JsonValue,
  withAbortSignal,
} from '@earendil-works/pi-roam/v1';
import type { ExecutionEnv, JsonObject, Models } from '@earendil-works/pi-roam/v1/worker';
import type { MachineProcessStarter } from '@earendil-works/pi-roam/v1/worker/environments';
import { fitsTrace, textTail } from './history.ts';
import { id, frameLimit as limit, profile } from './identity.ts';
import { modelParameters } from './model-parameters.ts';
import { bootstrap, source } from './program.ts';
import type { createSession as backend } from './session.ts';

export type Tool = {
  name: string;
  description: string;
  promptGuidelines?: string[];
  parameters: JsonObject;
  outputSchema?: JsonObject;
};
type Session = ReturnType<typeof backend>;
type Reply<K extends keyof Session> = Session[K] extends (...args: never[]) => infer T
  ? Awaited<T>
  : never;
type Model = NonNullable<ReturnType<Models['getModel']>>;
type ModelRequest = {
  provider: string;
  id: string;
  context: Parameters<Models['streamSimple']>[1];
} & Pick<
  NonNullable<Parameters<Models['streamSimple']>[2]>,
  'temperature' | 'maxTokens' | 'reasoning'
>;
type DocumentRequest = { key: string; value?: JsonValue };
type Frame = {
  ready?: boolean;
  warning?: number;
  retained?: boolean;
  id: number;
  tools?: Tool[];
  capturePayloads?: boolean;
  hooks?: string[];
  value: unknown;
  error?: string;
  cancel?: number;
} & (
  | { callback: number; action: 'document'; data: DocumentRequest }
  | { callback: number; action: 'submit'; data: string }
  | { callback: number; action: 'loadModels' }
  | { callback: number; action: 'model'; owner?: string; data: ModelRequest }
  | { callback?: undefined }
);
const producer = id;
function describe({
  id,
  name,
  provider,
  api,
  input,
  reasoning,
  contextWindow,
  maxTokens,
  cost,
}: Model) {
  return { id, name, provider, api, input, reasoning, contextWindow, maxTokens, cost };
}

export function createSession(
  starter: MachineProcessStarter,
  env: ExecutionEnv,
  key: string,
  submit: (text: string, signal: AbortSignal) => Promise<void>,
  observe: (event: object) => void,
  publish: (tools: Tool[]) => void,
  disconnected: () => void,
  activity: () => void,
  loadModels?: (signal: AbortSignal) => Promise<void>,
  document?: (data: DocumentRequest, signal: AbortSignal) => Promise<unknown>,
) {
  let child: Awaited<ReturnType<MachineProcessStarter['start']>> | undefined;
  let closed = false;
  let retained = false;
  let started = false;
  let listening = Promise.withResolvers<void>();
  let capturePayloads = false;
  let hooks: string[] = [];
  let models: Models | undefined;
  const catalogs = { tool: '', session: '' };
  const grants = new Map<string, Models>();
  let sequence = 0;
  const pending = new Map<number, (error?: Error, value?: unknown) => void>();
  const callbacks = new Map<number, AbortController>();
  function send(value: object) {
    const line = Buffer.from(`${JSON.stringify(value)}\n`);
    if (line.length > limit) throw Error('Machine request too large');
    if (!child || closed) throw Error('Machine session closed');
    child.write(line);
  }
  function stop(unexpected = false) {
    if (closed) return;
    closed = true;
    listening.resolve();
    for (const done of pending.values()) done(Error('Work machine process stopped'));
    for (const controller of callbacks.values()) controller.abort();
    if (unexpected && started) disconnected();
  }
  let settling: Promise<unknown> | undefined;
  async function close() {
    // A session restart can follow the final response before telemetry has
    // finished its run-end hook. Give that hook a bounded chance to flush.
    if (settling)
      await awaitWithContext(
        settling,
        withAbortSignal(AbortSignal.timeout(1000), BACKGROUND_CONTEXT),
      ).catch(() => {});
    stop();
    if (!child) return;
    child.closeStdin();
    const timer = setTimeout(() => child?.close(), 3000);
    // MachineProcess.exited rejects on close() and when Roam tears down the connection.
    try {
      await child.exited.catch(() => undefined);
    } finally {
      clearTimeout(timer);
      child.close();
    }
  }
  async function respond(frame: Frame) {
    const { callback } = frame;
    if (!callback || closed) return;
    const controller = new AbortController();
    callbacks.set(callback, controller);
    try {
      if (callbacks.size > 16) throw Error('Too many callbacks');
      if (frame.action === 'submit') {
        await submit(frame.data, controller.signal);
        send({ callback });
      } else if (frame.action === 'document') {
        if (!document) throw Error('Document access unavailable');
        const value = await document(frame.data, controller.signal);
        if (!controller.signal.aborted) send({ callback, value });
      } else if (frame.action === 'loadModels' && loadModels) {
        await loadModels(controller.signal);
        send({ callback });
      } else if (frame.action === 'model') {
        const { provider, id, context, maxTokens, temperature, reasoning } = frame.data;
        const registry =
          frame.owner !== undefined
            ? grants.get(frame.owner)
            : profile.models === true
              ? models
              : undefined;
        const model = registry?.getModel(provider, id);
        if (!registry || !model) throw Error('Model unavailable');
        const started = Date.now();
        const event = {
          llmGenerationId: crypto.randomUUID(),
          source: 'tool',
          model: { provider, model: id },
          observationName: producer,
        };
        observe({ ...event, status: 'started', createdAt: new Date(started).toISOString() });

        try {
          const value = await registry
            .streamSimple(model, context, {
              maxTokens,
              temperature,
              reasoning,
              signal: controller.signal,
            })
            .result();
          if (!controller.signal.aborted) send({ callback, value });
          const completed = value.stopReason !== 'error' && value.stopReason !== 'aborted';
          observe({
            ...event,
            status: completed ? 'completed' : 'failed',
            createdAt: new Date().toISOString(),
            durationMs: Date.now() - started,
            usage: value.usage,
            stopReason: value.stopReason,
          });
        } catch (error) {
          observe({
            ...event,
            status: 'failed',
            createdAt: new Date().toISOString(),
            durationMs: Date.now() - started,
          });
          throw error;
        }
      }
    } catch {
      if (!closed) send({ callback, error: 'Roam request failed' });
    } finally {
      callbacks.delete(callback);
    }
  }
  function receive(frame: Frame) {
    if (frame.warning !== undefined) {
      const diagnostic =
        profile.warnings?.[frame.warning]?.[1] ??
        (started
          ? 'Runtime warning. Check extension settings and storage on the Work machine.'
          : profile.skills
            ? 'CLI initialization failed. Check the configuration and file permissions on the Work machine.'
            : 'Startup warning. Check extension settings and dependencies on the Work machine.');
      console.error(`[${id}] ${diagnostic.slice(0, 512)}`);
      return;
    }
    if (frame.ready) {
      listening.resolve();
      return;
    }
    if (frame.cancel) {
      callbacks.get(frame.cancel)?.abort();
      return;
    }
    if (frame.callback) {
      void respond(frame);
      return;
    }
    // Catalog changes outlive a caller cancelling its wait.
    if (frame.tools) publish(frame.tools);
    if (frame.retained !== undefined && retained !== frame.retained) {
      retained = frame.retained;
      activity();
    }
    const done = pending.get(frame.id);
    if (!done) return;
    if (frame.capturePayloads !== undefined) capturePayloads = frame.capturePayloads;
    if (frame.hooks) hooks = frame.hooks;
    done(frame.error ? Error(frame.error) : undefined, frame.value);
  }
  const decoder = new TextDecoder();
  let buffer = '';
  function onStdout(chunk: Uint8Array) {
    if (closed) return;
    try {
      buffer += decoder.decode(chunk, { stream: true });
      let end = buffer.indexOf('\n');
      while (end >= 0) {
        if (end > limit) throw Error('Machine output too large');
        receive(JSON.parse(buffer.slice(0, end)));
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf('\n');
      }
      if (buffer.length > limit) throw Error('Machine output too large');
    } catch {
      stop(true);
      child?.close();
    }
  }
  function request<K extends keyof Session>(
    action: K,
    args: unknown[],
    ctx?: Context,
    tool?: { name: string; call: string; models: Models },
  ): Promise<Reply<K>> {
    return new Promise((resolve, reject) => {
      if (pending.size >= 16) throw Error('Too many active machine requests');
      const ticket = ++sequence;
      // An approval resumes the existing tool promise under its original call ID.
      const owner =
        tool && (profile.models === true || profile.models === tool.name) ? tool.call : undefined;
      if (owner !== undefined && grants.has(owner)) throw Error('Duplicate Work call');
      const deadline = AbortSignal.timeout(
        action === 'execute' || action === 'resume' ? 900000 : action === 'end' ? 300000 : 30000,
      );
      const signal = ctx?.abortSignal ? AbortSignal.any([deadline, ctx.abortSignal]) : deadline;
      signal.throwIfAborted();
      const abort = () => {
        done(signal.reason);
        if (!closed) send({ cancel: ticket });
      };
      const done = (error?: Error, value?: unknown) => {
        pending.delete(ticket);
        if (owner !== undefined) grants.delete(owner);
        signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value as Reply<K>);
      };
      pending.set(ticket, done);
      signal.addEventListener('abort', abort, { once: true });
      try {
        const kind = tool ? 'tool' : 'session';
        let registry: Models | undefined;
        if (tool && owner !== undefined) {
          registry = tool.models;
          grants.set(owner, registry);
        } else if (action === 'input' || action === 'selectModel') {
          registry = models;
        }
        const list = registry?.getModels().map(describe);
        const snapshot = list && JSON.stringify(list);
        send({
          ...(action === 'start' ? { source, key } : {}),
          id: ticket,
          owner,
          action,
          args,
          models: snapshot !== catalogs[kind] ? list : undefined,
        });
        if (snapshot) catalogs[kind] = snapshot;
      } catch (error) {
        done(error as Error);
      }
    });
  }
  return {
    get capturePayloads() {
      return capturePayloads;
    },
    get busy() {
      return !started || pending.size > 0 || callbacks.size > 0;
    },
    get retained() {
      return retained;
    },
    get closed() {
      return closed;
    },
    close,
    async start(ctx: Context) {
      const startup = withAbortSignal(AbortSignal.timeout(30000), ctx);
      // No feature code has been sent while waiting for a process handle. A
      // stalled acknowledgement can be retried here, never after start.
      async function launch(
        retry: boolean,
      ): Promise<Awaited<ReturnType<MachineProcessStarter['start']>>> {
        const timeout = AbortSignal.timeout(retry ? 3500 : 5000);
        const attempt = withAbortSignal(timeout, startup);
        let claimed = false;
        const opening = starter.start(
          env,
          {
            argv: ['node', '--input-type=module', '-e', bootstrap, id],
            onStdout(chunk) {
              if (!attempt.abortSignal?.aborted || claimed) onStdout(chunk);
            },
          },
          attempt,
        );
        try {
          const handle = await awaitWithContext(opening, attempt);
          claimed = true;
          return handle;
        } catch (error) {
          void opening.then(
            (late) => {
              void late.exited.catch(() => {});
              late.close();
            },
            () => {},
          );
          if (retry && timeout.aborted && !closed && !startup.abortSignal?.aborted) {
            listening = Promise.withResolvers<void>();
            return launch(false);
          }
          throw error;
        }
      }
      child = await launch(true);
      void child.exited.then(
        () => stop(true),
        () => stop(true),
      );
      await awaitWithContext(listening.promise, startup);
      startup.abortSignal?.throwIfAborted();
      if (closed) {
        child.close();
        throw Error('Work machine unavailable');
      }
      const resources = await request('start', [], startup);
      started = true;
      return resources;
    },
    selectModel(model: Model | undefined, ctx: Context) {
      return request('selectModel', [model ? describe(model) : null], ctx);
    },
    checkRetention(ctx: Context) {
      return request('retained', [], ctx);
    },
    has: (name: string) => hooks.includes(name),
    useModels(value: Models) {
      if (profile.models === true) models = value;
    },
    execute(tool: Tool, call: string, args: JsonObject, ctx: Context, models: Models) {
      return request('execute', [tool.name, call, args], ctx, { name: tool.name, call, models });
    },
    emit(...[type, data, ctx]: Parameters<Session['emit']>) {
      return request('emit', [type, data], ctx);
    },
    input(...[text, images, history, ctx, sources]: Parameters<Session['input']>) {
      // Match the telemetry inline-media budget. Keep metadata for omitted
      // images without copying the attachment payload into a second frame.
      if (profile.observe && !capturePayloads) return request('input', ['', undefined, []], ctx);
      if (profile.observe && images) {
        let remaining = 600_000;
        images = images.map((image) => {
          if (image.data.length > remaining) return { ...image, data: '' };
          remaining -= image.data.length;
          return image;
        });
      }
      return request('input', [textTail(text, 4 * 1024 * 1024), images, history, sources], ctx);
    },
    resume(
      call: string,
      token: string,
      allow: boolean,
      ctx: Context,
      name: string,
      models: Models,
    ) {
      return request('resume', [call, token, allow], ctx, { name, call, models });
    },
    authorize(data: object, approved: { digest: string; session: boolean } | null, ctx: Context) {
      return request('authorize', [data, approved], ctx);
    },
    afterTools(ctx: Context) {
      return request('afterTools', [], ctx);
    },
    response(...[message, ctx]: Parameters<Session['response']>) {
      if (profile.observe && (!capturePayloads || !fitsTrace(message))) {
        if (message.role !== 'assistant') return Promise.resolve();
        // Provider errors, diagnostics and deferred handles can contain private data.
        const metadata = {
          role: message.role,
          timestamp: message.timestamp,
          model: message.model,
          provider: message.provider,
          api: message.api,
          responseId: message.responseId,
          responseModel: message.responseModel,
          usage: message.usage,
          stopReason: message.stopReason,
          content: capturePayloads ? [{ type: 'text', text: '[truncated]' }] : [],
        };
        return request('response', [metadata], ctx);
      }
      return request('response', [message], ctx);
    },
    provider(...[model, payload, ctx]: Parameters<Session['provider']>) {
      const input =
        capturePayloads && fitsTrace(payload)
          ? payload
          : {
              ...modelParameters(payload),
              ...(capturePayloads ? { truncated: true } : {}),
            };
      return request('provider', [describe(model), input], ctx);
    },
    end(...[ctx, outcome, run]: Parameters<Session['end']>) {
      const result = request('end', run ? [outcome, run] : [outcome ?? 'completed'], ctx);
      if (profile.observe) settling = result;
      return result;
    },
  };
}
