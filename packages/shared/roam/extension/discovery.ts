import { type Context, sleep, withAbortSignal } from '@earendil-works/pi-roam/v1';

// One scan per open harness. Location and permission changes can arrive during
// startup, a capacity wait or a retry. Queue only the affected conversations.
export function discover(
  lifetime: Context,
  first: string | undefined,
  rest: string[],
  restore: (key: string, ctx: Context, probe: boolean) => Promise<boolean>,
  busy: (active: boolean) => void,
) {
  const stop = new AbortController();
  const ctx = withAbortSignal(stop.signal, lifetime);
  const pending = new Set(rest);
  let running = false;
  const seed = first ? restore(first, ctx, false) : undefined;

  async function drain(initial?: Promise<boolean>) {
    running = true;
    busy(true);
    try {
      if (initial && first && !(await initial)) pending.add(first);
      let delay = 1000;
      while (pending.size) {
        const retry = [];
        for (const key of pending) {
          ctx.abortSignal?.throwIfAborted();
          pending.delete(key);
          if (!(await restore(key, ctx, true))) retry.push(key);
        }
        if (retry.length) {
          for (const key of retry) pending.add(key);
          await sleep(delay, ctx);
          delay = Math.min(30000, delay * 2);
        }
      }
    } catch {
      if (!ctx.abortSignal?.aborted) console.error('[pi-roam] Work discovery failed');
    } finally {
      running = false;
      if (!stop.signal.aborted) busy(false);
    }
  }
  function enqueue(keys: Iterable<string>) {
    if (ctx.abortSignal?.aborted) return;
    for (const key of keys) pending.add(key);
    if (!running && pending.size) void drain();
  }
  void drain(seed);
  return { seed, enqueue, abort: () => stop.abort() };
}
