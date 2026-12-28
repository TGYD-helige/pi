import { randomUUID } from 'node:crypto';
import type { JsonObject } from '@earendil-works/pi-roam/v1/worker';
import type { FeatureContext, FeatureTool, FeatureToolResult as Result } from './contracts.ts';

export function createApprovals() {
  // Hold the slot through a confirmation, until the underlying action settles.
  let running = false;
  const queue = new Set<() => void>();
  async function sequential(signal: AbortSignal, run: () => Promise<Result>) {
    signal.throwIfAborted();
    if (running) {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          queue.delete(start);
          reject(signal.reason);
        };
        const start = () => {
          signal.removeEventListener('abort', cancel);
          queue.delete(start);
          resolve();
        };
        queue.add(start);
        signal.addEventListener('abort', cancel, { once: true });
      });
    }
    running = true;
    try {
      signal.throwIfAborted();
      return await run();
    } finally {
      const next = queue.values().next().value;
      if (next) next();
      else running = false;
    }
  }

  // Preserve the exact candidate set (or the derived goal) across a human
  // confirmation. Never rerun a destructive command to reconstruct its preview.
  const waiting = new Map<
    string,
    {
      call: string;
      tool: FeatureTool<JsonObject>;
      checks?: Set<string>;
      finish: (allow: boolean, signal: AbortSignal) => Promise<Result>;
    }
  >();
  return {
    sequential,
    pending: () => running || waiting.size > 0,
    async resume(call: string, token: string, allow: boolean, signal: AbortSignal) {
      const approval = waiting.get(token);
      if (!approval || approval.call !== call)
        throw Error('[approval_expired] The pending action is no longer available.');
      return approval.finish(allow, signal);
    },

    async execute(
      tool: FeatureTool<JsonObject>,
      call: string,
      args: JsonObject,
      signal: AbortSignal,
      base: FeatureContext,
      onSuccess?: () => void,
    ) {
      const pending = Promise.withResolvers<{
        prompt: string;
        token: string;
        policyChecks?: string[];
      }>();

      // Only exact, inert checks declared by a pending batch can skip the queue and write tracking.
      const check = args.args;
      const checking =
        typeof check === 'string' &&
        Object.keys(args).length === 1 &&
        [...waiting.values()].some((entry) => entry.tool === tool && entry.checks?.has(check));
      const serial = tool.executionMode === 'sequential' && !checking;
      let allowed = true;
      const confirm = async (
        title: string,
        message: string,
        options?: { signal?: AbortSignal; policyChecks?: string[] },
      ) => {
        allowed = false;
        if (checking || waiting.size >= 16 || asked) return false;
        asked = true;
        const prompt = `${title}\n${message}`;
        if (prompt.length > 20000) return false;
        const checks = options?.policyChecks;
        if (
          checks &&
          (checks.length > 10000 ||
            checks.reduce((bytes, check) => bytes + Buffer.byteLength(check), 0) > 1024 * 1024)
        )
          throw Error('[policy_check_limit] Batch too large to authorize. No changes were made.');
        const token = randomUUID();
        const decision = Promise.withResolvers<boolean>();
        const stop = AbortSignal.any([
          workSignal,
          AbortSignal.timeout(300000),
          ...(options?.signal ? [options.signal] : []),
        ]);
        stop.throwIfAborted();
        const expire = () => {
          waiting.delete(token);
          decision.resolve(false);
        };
        stop.addEventListener('abort', expire, { once: true });
        waiting.set(token, {
          call,
          tool,
          checks: checks?.length ? new Set(checks) : undefined,
          finish: async (allow, resumed) => {
            waiting.delete(token);
            const cancel = () => controller.abort();
            resumed.addEventListener('abort', cancel, { once: true });
            try {
              decision.resolve(allow && !stop.aborted && !resumed.aborted);
              return await result;
            } finally {
              resumed.removeEventListener('abort', cancel);
            }
          },
        });
        pending.resolve({ prompt, token, ...(checks ? { policyChecks: checks } : {}) });
        try {
          allowed = await decision.promise;
          return allowed;
        } finally {
          stop.removeEventListener('abort', expire);
        }
      };
      let asked = false;
      const controller = new AbortController();
      const workSignal = AbortSignal.any([signal, controller.signal]);
      const run = () =>
        tool.execute(call, args, workSignal, undefined, {
          ...base,
          signal: workSignal,
          hasUI: true,
          ui: { ...base.ui, confirm },
        });
      const result = (serial ? sequential(workSignal, run) : run()).then((value) => {
        if (!checking && allowed && !value.isError) onSuccess?.();
        return value;
      });
      return Promise.race([result, pending.promise]);
    },
  };
}
