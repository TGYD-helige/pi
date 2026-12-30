import type { ScheduledTaskStore } from './scheduler.js';

// JSON serializes the whole file. Fallback stores serialize each task within one instance.
const queues = new WeakMap<ScheduledTaskStore, Map<string, Promise<unknown>>>();

export async function serializeWrite<T>(
  store: ScheduledTaskStore,
  id: string,
  signal: AbortSignal | undefined,
  operation: (beginWrite: () => void) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  let writes = queues.get(store);
  if (!writes) {
    writes = new Map();
    queues.set(store, writes);
  }
  const previous = writes.get(id) ?? Promise.resolve();
  // Only the caller can leave early. Its queue slot must still wait for the previous write.
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const stopListening = () => signal?.removeEventListener('abort', abort);
    const beginWrite = () => {
      signal?.throwIfAborted();
      // Once the store starts writing, only its result can tell us what happened.
      stopListening();
    };
    const start = () => {
      signal?.throwIfAborted();
      return operation(beginWrite);
    };
    const pending = previous.then(start, start).finally(() => {
      stopListening();
      if (writes.get(id) === pending) writes.delete(id);
    });
    writes.set(id, pending);
    pending.then(resolve, reject);
  });
}
