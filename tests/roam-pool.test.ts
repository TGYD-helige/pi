import { setImmediate as nextTurn } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { createPool } from '../packages/shared/roam/extension/pool.ts';

const state = vi.hoisted(() => ({
  denied: new Set<string>(),
  opened: [] as string[],
  busy: 0,
  pinned: new Set<string>(),
  fail: new Set<string>(),
  profile: { background: true, skills: false },
  sleep: vi.fn(),
}));
vi.mock('@earendil-works/pi-roam/v1', () => ({
  sleep: state.sleep,
  withAbortSignal: (abortSignal: AbortSignal) => ({ abortSignal }),
  contribute: (_host: unknown, _id: string, run: Function) => run(_host),
  awaitWithContext: (value: Promise<unknown>, { abortSignal }: { abortSignal?: AbortSignal }) => {
    if (!abortSignal) return value;
    return new Promise((resolve, reject) => {
      abortSignal.throwIfAborted();
      const abort = () => reject(abortSignal.reason);
      abortSignal.addEventListener('abort', abort, { once: true });
      value.then(resolve, reject).finally(() => abortSignal.removeEventListener('abort', abort));
    });
  },
  untilAborted: (ctx: { done: Promise<void> }) => ctx.done,
}));
vi.mock('@earendil-works/pi-roam/v1/harness', () => ({ conversationKey: String }));
vi.mock('@earendil-works/pi-roam/v1/worker', () => ({
  WorkerBusy: 'busy',
  WorkerRuntime: 'runtime',
}));
vi.mock('@earendil-works/pi-roam/v1/worker/environments', () => ({
  MachineProcesses: 'processes',
}));
vi.mock('@earendil-works/pi-roam/v1/worker/harness', () => ({
  HeldThings: 'held',
  SessionHarness: 'harness',
}));
vi.mock('./agent-error.ts', () => import('../packages/shared/src/agent-error.ts'));
vi.mock('./identity.ts', () => ({ id: 'scheduler', profile: state.profile }));
vi.mock('../packages/shared/roam/extension/plugin.ts', () => ({ extension: { id: String } }));
vi.mock('../packages/shared/roam/extension/machine.ts', () => ({
  createSession: (
    _starter: unknown,
    _env: unknown,
    key: string,
    _submit: unknown,
    _observe: unknown,
    _publish: unknown,
    disconnected: () => void,
  ) => ({
    disconnect() {
      this.closed = true;
      disconnected();
    },
    async checkRetention() {},
    get retained() {
      return state.pinned.has(key);
    },
    async start() {
      state.opened.push(key);
      if (state.fail.delete(key)) throw Error('fail once');
      return {
        skills: state.profile.skills ? 'Fixture skills' : '',
        disposable: state.profile.skills,
      };
    },
    closed: false,
    async close() {
      this.closed = true;
    },
  }),
}));

describe('background Work recovery', () => {
  let changed: (key: string, folder?: string) => Promise<void>;
  let held: () => Promise<void>;
  async function withPool(run: (pool: ReturnType<typeof createPool>) => Promise<void>) {
    state.opened.length = 0;
    state.pinned.clear();
    state.denied.clear();
    state.fail.clear();
    state.profile.background = true;
    state.profile.skills = false;
    state.sleep.mockReset();
    const done = Promise.withResolvers<void>();
    const watch = (value: unknown, start = (_fn: Function) => {}) => ({
      value,
      watch: async () => ({ value, start, stop() {} }),
    });
    const locations = Object.fromEntries(
      Array.from({ length: 18 }, (_, i) => [i, { machine: 'local', folder: String(i) }]),
    );
    const registries: Record<string, unknown> = {
      harness: watch({
        locations: watch({ ...locations }, (fn) => {
          changed = async (key, folder = key) => {
            locations[key] = { machine: 'local', folder };
            await fn({ kind: 'value', value: { ...locations } });
          };
        }),
        location: async (key: string) => locations[key],
        env: async ({ folder }: { folder: string }) => (state.denied.has(folder) ? undefined : {}),
      }),
      runtime: watch({ session: 'test' }),
      processes: watch({}),
      held: watch({}, (fn) => {
        held = () => fn();
      }),
    };
    let live!: Promise<void>;
    const pool = createPool(
      {
        writable: () => ({
          set: (value: number) => {
            state.busy = value;
          },
        }),
        contribute() {},
        registry: (key: string) => registries[key],
        onLive: (fn: Function) => {
          live = fn({ done: done.promise });
        },
      } as never,
      () => true,
      () => {},
    );
    try {
      await vi.waitFor(() => expect(pool.open).toBeTruthy());
      await run(pool);
    } finally {
      done.resolve();
      await live;
    }
  }

  it('restores later locations and re-granted Work without probing unchanged folders', async () => {
    await withPool(async (pool) => {
      state.pinned.add('test:17');
      state.pinned.add('test:18');
      await pool.ready({} as never);
      await vi.waitFor(() => expect(state.opened).toHaveLength(18));
      state.denied.add('17');
      await held();
      expect(pool.lookup('17' as never)).toBeUndefined();
      state.denied.clear();
      await held();
      await changed('18');
      await vi.waitFor(() => expect(state.opened.slice(18).sort()).toEqual(['test:17', 'test:18']));
      await held();
      await changed('18');
      expect(state.opened).toHaveLength(20);
      await changed('18', 'moved');
      await vi.waitFor(() => expect(pool.lookup('18' as never)?.location.folder).toBe('moved'));
    });
  });

  it('discovers pending work past 16 locations without keeping every idle process', async () => {
    await withPool(async (pool) => {
      state.pinned.add('test:17');
      await pool.ready({} as never);
      await vi.waitFor(() => expect(state.opened).toContain('test:17'));
      expect(pool.lookup('17' as never)).toBeDefined();
      expect(pool.lookup('1' as never)).toBeUndefined();
      expect(state.busy).toBe(1);
      await pool.ready({} as never);
      expect(state.opened).toHaveLength(18);
    });
  });

  it('waits for capacity and resumes after a timer releases its slot', async () => {
    await withPool(async (pool) => {
      for (let i = 0; i < 16; i++) state.pinned.add('test:' + i);
      const slot = Promise.withResolvers<void>();
      state.sleep.mockReturnValue(slot.promise);
      await pool.ready({} as never);
      await vi.waitFor(() => expect(state.sleep).toHaveBeenCalledOnce());
      expect(state.opened).toHaveLength(16);
      state.pinned.delete('test:0');
      slot.resolve();
      await vi.waitFor(() => expect(state.opened).toContain('test:17'));
      expect(pool.lookup('0' as never)).toBeUndefined();
      expect(state.busy).toBe(15);
    });
  });

  it('retries failed probes after checking healthy locations', async () => {
    await withPool(async (pool) => {
      state.fail.add('test:1');
      await pool.ready({} as never);
      await vi.waitFor(() => expect(state.opened).toHaveLength(19));
      expect(state.opened.slice(-2)).toEqual(['test:17', 'test:1']);
      expect(state.busy).toBe(0);
    });
  });

  it('reserves a recovering background slot until its replacement starts', async () => {
    await withPool(async (pool) => {
      const open = (key: string) => pool.current(key as never, {} as never);
      for (let i = 1; i < 16; i++) {
        state.pinned.add('test:' + i);
        await open(String(i));
      }
      const old = (await open('0'))!;
      const retiring = Promise.withResolvers<void>();
      const drained = Promise.withResolvers<void>();
      old.feature.close = async () => {
        retiring.resolve();
        await drained.promise;
      };
      try {
        (old.feature as unknown as { disconnect(): void }).disconnect();
        await retiring.promise;
        state.pinned.add('test:16');
        await expect(open('16')).rejects.toThrow(/extension_busy/);
      } finally {
        drained.resolve();
      }
      await vi.waitFor(() =>
        expect(state.opened.filter((key) => key === 'test:0')).toHaveLength(2),
      );
    });
  });

  it('keeps the lifetime retry when the foreground caller cancels during shutdown', async () => {
    await withPool(async (pool) => {
      const session = (await pool.current('0' as never, {} as never))!;
      const retiring = Promise.withResolvers<void>();
      const drained = Promise.withResolvers<void>();
      session.feature.close = async () => {
        retiring.resolve();
        await drained.promise;
      };
      (session.feature as unknown as { disconnect(): void }).disconnect();
      const controller = new AbortController();
      const waiting = pool.current('0' as never, { abortSignal: controller.signal } as never);
      try {
        await retiring.promise;
        controller.abort();
        // Cancellation must reach the caller while shutdown is still blocked.
        await expect(Promise.race([waiting, nextTurn('still waiting')])).rejects.toBe(
          controller.signal.reason,
        );
      } finally {
        drained.resolve();
      }
      await vi.waitFor(() => expect(state.opened).toEqual(['test:0', 'test:0']), { timeout: 2000 });
    });
  });

  it('releases the retry hold when an idle scheduler starts successfully', async () => {
    await withPool(async (pool) => {
      state.fail.add('test:0');
      await pool.ready({} as never);
      await vi.waitFor(
        () => expect(state.opened.filter((key) => key === 'test:0')).toHaveLength(2),
        { timeout: 2000 },
      );
      expect(state.busy).toBe(0);
    });
  });

  it('closes discovery-only machines and reuses the session skills until access is lost', async () => {
    await withPool(async (pool) => {
      state.profile.background = false;
      state.profile.skills = true;
      await pool.ready({} as never);
      const first = await pool.current('0' as never, {} as never);
      expect(first?.feature.closed).toBe(true);
      expect(first?.skills).toBe('Fixture skills');
      expect(await pool.current('0' as never, {} as never)).toBe(first);
      expect(state.opened).toHaveLength(1);
      state.denied.add('0');
      await held();
      expect(pool.lookup('0' as never)).toBeUndefined();
    });
  });

  it('returns the startup cause and waits for the previous owner before reopening', async () => {
    await withPool(async (pool) => {
      state.profile.background = false;
      state.fail.add('test:0');
      const open = () => pool.current('0' as never, {} as never);
      await expect(open()).rejects.toThrow(/Cause.*fail once/);
      const old = await open();
      const drained = Promise.withResolvers<void>();
      old!.feature.close = () => drained.promise;
      pool.clear();
      const replacement = open();
      try {
        await new Promise((resolve) => setImmediate(resolve));
        expect(state.opened).toHaveLength(2);
      } finally {
        drained.resolve();
      }
      expect(await replacement).toBeDefined();
      expect(state.opened).toHaveLength(3);
    });
  });

  it('keeps a failed foreground start isolated and retries on the next ready', async () => {
    await withPool(async (pool) => {
      state.profile.background = false;
      state.fail.add('test:0');
      await pool.ready({} as never);
      await pool.ready({} as never);
      expect(state.opened).toEqual(['test:0', 'test:0']);
    });
  });
});
