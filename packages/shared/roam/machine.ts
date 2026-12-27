import {
  type Context,
  type FacetHost,
  method,
  str,
  uuidv7,
  withAbortSignal,
} from '@earendil-works/pi-roam/v1';
import { chord, type ExecutionEnv, type Models } from '@earendil-works/pi-roam/v1/worker';
import {
  MachineProcesses,
  type MachineProcessStarter,
} from '@earendil-works/pi-roam/v1/worker/environments';
import type { TypedModelAccess } from '@earendil-works/pi-roam/v1/worker/providers';
import { studio } from './plugin.ts';
import { bootstrap, program } from './program.ts';

type ImageAccess = {
  operation: 'list' | 'generate';
  models: Models;
  typed: TypedModelAccess | undefined;
};

const maxBytes = 64 * 1024;
const Runner = studio.local('runner', {
  version: 1,
  params: {},
  members: { run: method(str(), str()) },
});

// The standalone Roam host cannot import the Pi runner's dependencies.
function failure(code: string, message: string, reason?: unknown) {
  const original =
    reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
  const causeCode = reason instanceof Error && 'code' in reason ? reason.code : undefined;
  const cause = original && {
    source: 'roam',
    message: original.slice(0, 1024).replace(/[\r\n]+/g, ' '),
    ...(typeof causeCode === 'string' ? { code: causeCode.slice(0, 128) } : {}),
  };
  return {
    error: { code, message, ...(cause && { cause }) },
    errorCategory: code,
    message: `[${code}] ${message}` + (cause ? `\nCause (roam): ${cause.message}` : ''),
  };
}

// Keep job IDs and recovery state in the text the model sees as well as in script output.
export function mediaFailureReply<T extends { message: string; error: unknown }>(value: T) {
  const { message, error: _error, ...details } = value;
  const text = Object.keys(details).length ? message + '\n' + JSON.stringify(details) : message;
  return {
    isError: true as const,
    output: [{ type: 'text' as const, text }],
    structuredOutput: value,
  };
}

// ExecutionEnv is a live Work grant, not a serializable path. Keep it only for this local call.
export function machineRunner(host: FacetHost) {
  let active = 0;
  const calls = new Map<string, (starter: MachineProcessStarter) => Promise<string>>();
  host.serve(Runner, (_params, self) => {
    const processes = self.registry(MachineProcesses);
    return {
      run: async (id) => {
        const call = calls.get(id);
        if (!call) throw Error('Expired media request');
        calls.delete(id);
        // Chord can reject the caller before cancellation finishes on the machine.
        try {
          return await call(processes.value);
        } finally {
          active--;
        }
      },
    };
  });
  return async (
    env: ExecutionEnv | undefined,
    args: object,
    context: Context,
    timeout: number,
    images?: ImageAccess,
  ) => {
    if (!env)
      return failure('missing_workspace', 'Select a working folder before generating media.');
    const json = JSON.stringify(args);
    if (Buffer.byteLength(json) > maxBytes)
      return failure('input_limit', 'Media request exceeds 64 KiB. No request was sent.');
    const ctx = withAbortSignal(AbortSignal.timeout(timeout), context);
    // Reserve cleanup time from the original deadline, including remote startup.
    const stop = AbortSignal.any([ctx.abortSignal!, AbortSignal.timeout(timeout - 15000)]);
    const id = uuidv7();
    if (active >= 4)
      return failure(
        'media_busy',
        'Wait for an active media request to finish. No request was sent.',
      );
    active++;
    let started = false;
    calls.set(id, (starter) =>
      execute(
        starter,
        env,
        json,
        ctx,
        stop,
        () => {
          started = true;
        },
        images,
      ),
    );
    try {
      const output = await chord(
        async (scope) => (await scope.get(Runner, {})).run(id, scope),
        ctx,
      );
      const result = JSON.parse(output);
      if (!result?.data || typeof result.data !== 'object' || Array.isArray(result.data))
        throw Error('Invalid media response.');
      return result.data;
    } catch (error) {
      if (context.abortSignal?.aborted) throw error;
      if (!started)
        return failure(
          'media_start_failed',
          'Cannot start media process. No request was sent.',
          error,
        );
      return failure(
        'media_process_failed',
        'Cannot confirm result. Check the job folder before retrying.',
        error instanceof SyntaxError ? 'Invalid media response.' : error,
      );
    } finally {
      if (calls.delete(id)) active--;
    }
  };
}

async function imageCatalog(ctx: Context, models?: Models, typed?: TypedModelAccess) {
  const rows = await typed?.list('image', undefined, ctx);
  return (
    rows?.flatMap((row) =>
      row.models.map((m) => ({
        id: m.model,
        provider: row.provider,
        input: m.input,
        api: 'image',
      })),
    ) ??
    models
      ?.getModelsOfType('image')
      .map(({ id, provider, input, api }) => ({ id, provider, input, api }))
  );
}

async function execute(
  starter: MachineProcessStarter,
  env: ExecutionEnv,
  json: string,
  ctx: Context,
  stop: AbortSignal,
  onStart: () => void,
  images?: ImageAccess,
) {
  const { models, typed } = images ?? {};
  let catalog: Promise<void> | undefined;
  const chunks: Uint8Array[] = [];
  let imageRequest = false;
  let requested = false;
  let generation: Promise<void> | undefined;
  const lifetime = new AbortController();
  const providerSignal = AbortSignal.any([stop, lifetime.signal]);
  const maxImageBytes = 48 * 1024 * 1024;
  async function listImages() {
    const result = await imageCatalog(withAbortSignal(providerSignal, ctx), models, typed).catch(
      (error) =>
        failure(
          'image_catalog_failed',
          'Cannot list Roam image models. No request was sent.',
          error,
        ),
    );
    if (!providerSignal.aborted) child.write(JSON.stringify(result ?? []) + '\n');
  }

  async function generate(request: string) {
    try {
      providerSignal.throwIfAborted();
      const { provider, id, context, aspectRatio, size } = JSON.parse(request);
      const model = typed
        ? await typed.model(provider, id, 'image', withAbortSignal(providerSignal, ctx))
        : models?.getModelOfType('image', provider, id);
      providerSignal.throwIfAborted();
      if (!model || !models) throw Error('Unknown image model');
      const { output, stopReason, errorMessage } = await models.generateImages(
        model,
        { input: context.input },
        { signal: providerSignal, aspectRatio, size },
      );
      const line = JSON.stringify({
        output,
        stopReason,
        errorMessage: errorMessage?.slice(0, 4096),
      });
      if (Buffer.byteLength(line) > maxImageBytes) throw Error('Image response too large');
      if (!providerSignal.aborted) child.write(line + '\n');
    } catch {
      if (!providerSignal.aborted)
        child.write(
          '{"stopReason":"error","output":[],"errorMessage":"Roam image request failed. Check the provider before retrying."}\n',
        );
    }
  }
  let bytes = 0;
  const signal = ctx.abortSignal!;
  stop.throwIfAborted();
  const child = await starter.start(
    env,
    {
      argv: ['node', '--input-type=module', '-e', bootstrap],
      onStdout(chunk) {
        // Work asks for metadata only after checking local routes. Only the
        // generation tool may submit a provider request, even if Work sends one.
        if (!bytes && !catalog && !requested && images && chunk.length === 1 && chunk[0] === 63) {
          catalog = listImages().catch(() => child.close());
          return;
        }
        if (bytes === 0 && images?.operation === 'generate' && !requested && chunk[0] === 64)
          imageRequest = true;
        bytes += chunk.byteLength;
        if (bytes > (imageRequest ? maxImageBytes + 2 : maxBytes)) {
          if (imageRequest) child.close();
          return;
        }
        chunks.push(chunk);
        if (imageRequest && chunk.at(-1) === 10) {
          const request = Buffer.concat(chunks).toString('utf8', 1);
          chunks.length = 0;
          bytes = 0;
          imageRequest = false;
          requested = true;
          generation = generate(request);
        }
      },
    },
    ctx,
  );
  let kill: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    // Give the adapter time for its 10-second remote cancellation and manifest write.
    kill = setTimeout(() => child.close(), 12000);
    // Plain EOF requests remote cancellation. A host deadline only stops local work.
    if (stop.reason?.name === 'TimeoutError') child.write('timeout\n');
    child.closeStdin();
  };
  stop.addEventListener('abort', cancel, { once: true });
  child.exited.catch(() => {});
  try {
    stop.throwIfAborted();
    onStart();
    child.write(
      '[' +
        JSON.stringify(program) +
        ',' +
        json +
        ',' +
        JSON.stringify(images ? 'lazy' : []) +
        ']\n',
    );
    const code = await child.exited;
    signal.throwIfAborted();
    if (code !== 0) throw Error(`Media process exited with code ${code}.`);
    if (!bytes || bytes > maxBytes) throw Error('Empty or oversized media response.');
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    stop.removeEventListener('abort', cancel);
    clearTimeout(kill);
    lifetime.abort();
    child.close();
    await Promise.all([catalog, generation]);
  }
}
