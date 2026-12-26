import {
  type Context,
  type FacetHost,
  method,
  str,
  uuidv7,
  withAbortSignal,
} from '@earendil-works/pi-roam/v1';
import { chord, type ExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import {
  MachineProcesses,
  type MachineProcessStarter,
} from '@earendil-works/pi-roam/v1/worker/environments';
import { studio } from './plugin.ts';
import { bootstrap, program } from './program.ts';

const maxBytes = 64 * 1024;
const Runner = studio.local('runner', {
  version: 1,
  params: {},
  members: { run: method(str(), str()) },
});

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
  return async (env: ExecutionEnv | undefined, args: object, context: Context, timeout: number) => {
    if (!env) throw Error('[missing_workspace] Select a working folder before generating media.');
    const json = JSON.stringify(args);
    if (Buffer.byteLength(json) > maxBytes)
      throw Error('[input_limit] Media request exceeds 64 KiB.');
    const ctx = withAbortSignal(AbortSignal.timeout(timeout), context);
    // Reserve cleanup time from the original deadline, including remote startup.
    const stop = AbortSignal.any([ctx.abortSignal!, AbortSignal.timeout(timeout - 15000)]);
    const id = uuidv7();
    if (active >= 4) throw Error('[media_busy] Wait for an active media request to finish.');
    active++;
    calls.set(id, (starter) => execute(starter, env, json, ctx, stop));
    try {
      const output = await chord(
        async (scope) => (await scope.get(Runner, {})).run(id, scope),
        ctx,
      );
      const result = JSON.parse(output);
      if (result.error) throw Error(result.error);
      return result.data;
    } finally {
      if (calls.delete(id)) active--;
    }
  };
}

async function execute(
  starter: MachineProcessStarter,
  env: ExecutionEnv,
  json: string,
  ctx: Context,
  stop: AbortSignal,
) {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const signal = ctx.abortSignal!;
  stop.throwIfAborted();
  const child = await starter.start(
    env,
    {
      argv: ['node', '--input-type=module', '-e', bootstrap],
      onStdout(chunk) {
        bytes += chunk.byteLength;
        if (bytes <= maxBytes) chunks.push(chunk);
      },
    },
    ctx,
  );
  let kill: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    // Give the adapter time for its 10-second remote cancellation and manifest write.
    kill = setTimeout(() => child.close(), 12000);
    child.closeStdin();
  };
  stop.addEventListener('abort', cancel, { once: true });
  child.exited.catch(() => {});
  try {
    stop.throwIfAborted();
    child.write('[' + JSON.stringify(program) + ',' + json + ']\n');
    const code = await child.exited;
    signal.throwIfAborted();
    if (code !== 0 || !bytes || bytes > maxBytes)
      throw Error(
        '[media_process_failed] Cannot confirm result. Check the job folder before retrying.',
      );
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    stop.removeEventListener('abort', cancel);
    clearTimeout(kill);
    child.close();
  }
}
