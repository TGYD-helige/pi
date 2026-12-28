import { AsyncLocalStorage } from 'node:async_hooks';
import { frameLimit, id, profile } from './identity.ts';
import { registerFeature, resolveHome, withAgentToolErrors } from './feature.js';
import { validateToolArguments } from '@earendil-works/pi-ai/validation';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/event-stream';
import { createSession } from './session.ts';

export async function run(lines, key, start) {
  const scope = new AsyncLocalStorage();
  const active = new Map();
  const pending = new Map();
  let seq = 0;
  function send(value) {
    const line = JSON.stringify(value);
    if (Buffer.byteLength(line) + 1 > frameLimit) throw Error('Machine response too large');
    process.stdout.write(line + '\n');
  }
  function ask(action, data, signal) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      if (pending.size >= 16) throw Error('Too many pending machine requests');
      const callback = ++seq;
      const abort = () => {
        pending.delete(callback);
        send({ cancel: callback });
        reject(signal.reason);
      };
      send({ callback, action, data, owner: scope.getStore()?.owner });
      signal.addEventListener('abort', abort, { once: true });
      pending.set(callback, ({ value, error }) => {
        signal.removeEventListener('abort', abort);
        if (error) reject(Error(error));
        else resolve(value);
      });
    });
  }
  const session = createSession(
    process.cwd(),
    key,
    (text) => ask('submit', text, AbortSignal.timeout(30000)),
    resolveHome(),
    (host) => {
      if (profile.documents) host.document = (request, signal) => ask('document', request, signal);
      registerFeature(host);
    },
    (execute) => withAgentToolErrors({ name: 'command', execute }, undefined, id),
    (warning) => send({ warning }),
    (signal) => ask('loadModels', null, signal),
  );
  // Lifecycle tasks may outlive a hook. A tool only owns its active call.
  let sessionCatalog = [];
  let toolCatalog = [];
  const available = () => scope.getStore()?.catalog ?? sessionCatalog;
  let published;
  session.useModels({
    getModels: available,
    getModel: (provider, id) => available().find((m) => m.provider === provider && m.id === id),
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const signals = [AbortSignal.timeout(300000)];
      if (options?.signal) signals.push(options.signal);
      ask(
        'model',
        {
          provider: model.provider,
          id: model.id,
          context,
          maxTokens: options?.maxTokens,
          temperature: options?.temperature,
          reasoning: options?.reasoning,
        },
        AbortSignal.any(signals),
      ).then(
        (message) =>
          stream.push(
            message.stopReason === 'error' || message.stopReason === 'aborted'
              ? { type: 'error', reason: message.stopReason, error: message }
              : { type: 'done', reason: message.stopReason, message },
          ),
        () =>
          stream.push({
            type: 'error',
            reason: 'error',
            error: {
              role: 'assistant',
              stopReason: 'error',
              errorMessage: 'Roam model request failed',
              content: [],
            },
          }),
      );
      return stream;
    },
  });
  async function dispatch({ action, args }, ctx) {
    switch (action) {
      case 'retained':
        return session.retained();
      case 'start':
        return session.start(ctx);
      case 'execute': {
        const [name, call, input] = args;
        const tool = session.tools().find((t) => t.name === name);
        if (!tool) throw Error('[tool_unavailable] Tool is disabled.');
        try {
          const parsed = validateToolArguments(tool, {
            name,
            id: call,
            type: 'toolCall',
            arguments: input,
          });
          return session.execute(tool, call, parsed, ctx);
        } catch {
          throw Error('[invalid_arguments] Arguments do not match this Work tool.');
        }
      }
      case 'input':
        return session.input(args[0], args[1], args[2], ctx, args[3]);
      case 'end':
        return session.end(ctx, ...args);
      case 'resume':
      case 'authorize':
      case 'afterTools':
      case 'selectModel':
      case 'provider':
      case 'response':
      case 'emit':
        return session[action](...args, ctx);
      default:
        throw Error('Unknown machine operation');
    }
  }
  // Timers and listeners can settle without another request from the harness.
  let retained = false;
  function retention() {
    retained = session.retained();
    return retained;
  }
  const retentionTimer =
    profile.background &&
    setInterval(() => {
      const next = session.retained();
      if (next !== retained) {
        retained = next;
        send({ retained });
      }
    }, 1000).unref();
  try {
    async function* requests() {
      yield start;
      for await (const line of lines) yield JSON.parse(line);
    }
    for await (const request of requests()) {
      const { id, cancel, callback, action } = request;
      if (callback) {
        pending.get(callback)?.(request);
        pending.delete(callback);
        continue;
      }
      if (cancel) {
        active.get(cancel)?.abort();
        continue;
      }
      if (active.size >= 16) {
        send({ id, error: 'Too many active machine operations' });
        continue;
      }
      const controller = new AbortController();
      active.set(id, controller);
      let access;
      if (request.owner !== undefined) {
        if (request.models) toolCatalog = request.models;
        access = { owner: request.owner, catalog: toolCatalog };
      } else if (request.models) sessionCatalog = request.models;
      void scope
        .run(access, dispatch, request, { abortSignal: controller.signal })
        .then((value) => {
          const tools = session.tools();
          send({
            id,
            value,
            retained: retention(),
            capturePayloads:
              action === 'start' && profile.observe ? session.capturePayloads : undefined,
            hooks: action === 'start' ? session.hooks() : undefined,
            tools:
              tools === published
                ? undefined
                : tools.map(
                    ({ name, description, parameters, outputSchema, promptGuidelines }) => ({
                      promptGuidelines,
                      name,
                      description,
                      parameters,
                      outputSchema,
                    }),
                  ),
          });
          published = tools;
        })
        .catch((error) =>
          send({
            id,
            retained: retention(),
            error: String(error?.message || 'Machine operation failed').slice(0, 4096),
          }),
        )
        .finally(() => active.delete(id));
    }
  } finally {
    if (retentionTimer) clearInterval(retentionTimer);
    for (const controller of active.values()) controller.abort();
    for (const reply of pending.values()) reply({ error: 'Session closed' });
    await session.close();
  }
}
