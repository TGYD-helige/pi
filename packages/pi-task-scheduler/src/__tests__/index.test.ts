import { describe, expect, it, vi } from 'vitest';
import {
  appendTaskHistory,
  createTaskHistoryEntry,
  matchesScheduledTaskScope,
  PersistentTaskScheduler,
  resolveScheduledTaskDefinition,
  type ScheduledTask,
  type ScheduledTaskStore,
  type SchedulerLock,
  scheduleExpressionForCroner,
  type TaskSchedulerScope,
} from '../index.js';

const model = { provider: 'test', model: 'test-model' };

describe('task scheduler', () => {
  it('rejects enabling an older task with an unrepresentable interval before saving', async () => {
    const store = new MemoryScheduledTaskStore();
    const scheduler = new PersistentTaskScheduler({
      store,
      lock: new MemorySchedulerLock(),
      runner: async () => {},
    });
    const task = await scheduler.create({
      type: 'interval',
      schedule: '10000000000000s',
      intervalSeconds: 10_000_000_000_000,
      enabled: false,
      sessionId: 'fixture',
      toolPolicyProfile: 'scheduled',
      prompt: 'fixture',
      model,
    });
    await expect(scheduler.update(task.id, { enabled: true })).rejects.toMatchObject({
      code: 'invalid_interval_schedule',
    });
    expect(await scheduler.get(task.id)).toMatchObject({ enabled: false });
  });

  it('releases its lock when startup cannot read stored tasks', async () => {
    const store = new MemoryScheduledTaskStore();
    const failure = new Error('storage unavailable');
    vi.spyOn(store, 'list').mockRejectedValueOnce(failure);
    const lock = new MemorySchedulerLock();
    const scheduler = new PersistentTaskScheduler({ store, lock, runner: async () => {} });
    await expect(scheduler.start()).rejects.toBe(failure);
    expect(scheduler.isActive()).toBe(false);
    expect(lock.isAcquired()).toBe(false);
    await scheduler.start();
    expect(scheduler.isActive()).toBe(true);
    await scheduler.stop();
  });

  it('steps down instead of crashing when lock renewal throws', async () => {
    await withFakeClock(async () => {
      const lock = new MemorySchedulerLock();
      const extend = vi.fn(async () => {
        throw new Error('redis offline');
      });
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const scheduler = new PersistentTaskScheduler({
        store: new MemoryScheduledTaskStore(),
        lock: Object.assign(lock, { extend }),
        runner: async () => {},
        lockHeartbeatMs: 1_000,
      });
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(extend).toHaveBeenCalledOnce();
      expect(scheduler.isActive()).toBe(false);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('Renew scheduler lock'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(scheduler.isActive()).toBe(true);
      await scheduler.stop();
      errors.mockRestore();
    });
  });

  it('takes over leadership after the current holder releases the lock', async () => {
    await withFakeClock(async () => {
      const lock = new MemorySchedulerLock();
      const options = { store: new MemoryScheduledTaskStore(), lock, lockHeartbeatMs: 1_000 };
      const leader = new PersistentTaskScheduler({ ...options, runner: async () => {} });
      const standby = new PersistentTaskScheduler({ ...options, runner: async () => {} });
      await leader.start();
      await standby.start();
      expect(standby.isActive()).toBe(false);
      await leader.stop();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(standby.isActive()).toBe(true);
      await standby.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(standby.isActive()).toBe(false);
    });
  });

  it('releases the last timer after a failed one-shot run', async () => {
    vi.useFakeTimers();
    const scheduler = new PersistentTaskScheduler({
      store: new MemoryScheduledTaskStore(),
      lock: new MemorySchedulerLock(),
      runner: async () => {
        throw Error('fixture');
      },
    });
    try {
      await scheduler.start();
      const task = await scheduler.create({
        type: 'once',
        intervalSeconds: 0,
        schedule: new Date(Date.now() + 1000).toISOString(),
        enabled: true,
        sessionId: 'fixture',
        toolPolicyProfile: 'scheduled',
        prompt: 'fixture',
        model,
      });
      expect(scheduler.hasPendingWork()).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect((await scheduler.get(task.id))?.lastStatus).toBe('error');
      expect(scheduler.hasPendingWork()).toBe(false);
    } finally {
      await scheduler.stop();
      vi.useRealTimers();
    }
  });

  it('normalizes interval, once, cron, and RRULE schedules', () => {
    expect(resolveScheduledTaskDefinition({ type: 'interval', schedule: '10m' })).toMatchObject({
      type: 'interval',
      schedule: '10m',
      intervalSeconds: 600,
    });
    expect(resolveScheduledTaskDefinition({ type: 'cron', schedule: '0 9 * * *' })).toMatchObject({
      type: 'cron',
      schedule: '0 9 * * *',
      intervalSeconds: 0,
    });
    expect(resolveScheduledTaskDefinition({ type: 'once', schedule: '+5m' }).schedule).toEqual(
      expect.stringMatching(/T.*Z$/),
    );
    expect(scheduleExpressionForCroner('RRULE:FREQ=WEEKLY;BYHOUR=7;BYMINUTE=30;BYDAY=FR')).toBe(
      '30 7 * * 5',
    );
  });

  it('runs tasks through the injected runner and emits lifecycle hooks', async () => {
    const events: string[] = [];
    const scheduler = new PersistentTaskScheduler({
      store: new MemoryScheduledTaskStore(),
      lock: new MemorySchedulerLock(),
      runner: async (task, run) => {
        events.push(`runner:${task.prompt}:${run.sessionId.startsWith('scheduled-run-')}`);
      },
      hooks: {
        onSchedulerStarted: () => {
          events.push('scheduler:start');
        },
        onTaskStarted: ({ task }) => {
          events.push(`task:start:${task.prompt}`);
        },
        onTaskCompleted: ({ task }) => {
          events.push(`task:done:${task.runCount}`);
        },
      },
    });

    const task = await scheduler.create({
      sessionId: 'scheduled-1',
      prompt: 'check things',
      type: 'interval',
      schedule: '1h',
      intervalSeconds: 3600,
      enabled: true,
      model,
      toolPolicyProfile: 'scheduled',
    });

    await scheduler.start();
    await scheduler.runNow(task.id);
    await waitFor(async () => (await scheduler.get(task.id))?.runCount === 1);
    await scheduler.stop();

    expect(events).toEqual([
      'scheduler:start',
      'task:start:check things',
      'runner:check things:true',
      'task:done:1',
    ]);
    expect((await scheduler.get(task.id))?.lastStatus).toBe('success');
  });

  it('does not run the same task concurrently', async () => {
    let starts = 0;
    let release: (() => void) | undefined;
    const scheduler = new PersistentTaskScheduler({
      store: new MemoryScheduledTaskStore(),
      lock: new MemorySchedulerLock(),
      runner: async () => {
        starts += 1;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });
    const task = await scheduler.create({
      sessionId: 'scheduled-1',
      prompt: 'slow check',
      type: 'interval',
      schedule: '1h',
      intervalSeconds: 3600,
      enabled: true,
      model,
      toolPolicyProfile: 'scheduled',
    });

    await scheduler.start();
    await scheduler.runNow(task.id);
    await waitFor(() => starts === 1);
    await scheduler.runNow(task.id);
    await delay(20);
    expect(starts).toBe(1);
    release?.();
    await waitFor(async () => (await scheduler.get(task.id))?.runCount === 1);
    await scheduler.stop();
  });

  it.each([
    new Error('secret-provider-body'),
    new DOMException('secret-provider-body', 'TimeoutError'),
  ])('records safe failed task runs and emits failure hooks (%s)', async (error) => {
    const failures: string[] = [];
    const scheduler = new PersistentTaskScheduler({
      store: new MemoryScheduledTaskStore(),
      lock: new MemorySchedulerLock(),
      runner: async () => {
        throw error;
      },
      hooks: {
        onTaskFailed: ({ error }) => {
          failures.push(error);
        },
      },
    });
    const task = await scheduler.create({
      sessionId: 'scheduled-1',
      prompt: 'bad check',
      type: 'interval',
      schedule: '1h',
      intervalSeconds: 3600,
      enabled: true,
      model,
      toolPolicyProfile: 'scheduled',
    });

    await scheduler.start();
    await scheduler.runNow(task.id);
    await waitFor(async () => (await scheduler.get(task.id))?.lastStatus === 'error');

    const failed = await scheduler.get(task.id);
    expect(failed?.lastError).not.toContain('secret-provider-body');
    expect(failed?.lastError).toContain(error.name === 'TimeoutError' ? 'timed out' : 'failed');
    expect(failed?.runHistory?.at(-1)).toMatchObject({
      status: 'error',
      message: failed?.lastError,
    });
    expect(failures).toEqual([failed?.lastError]);
    await scheduler.stop();
  });

  it('keeps task execution isolated from hook failures', async () => {
    let ran = false;
    const scheduler = new PersistentTaskScheduler({
      store: new MemoryScheduledTaskStore(),
      lock: new MemorySchedulerLock(),
      runner: async () => {
        ran = true;
      },
      hooks: {
        onTaskStarted: () => {
          throw new Error('hook failed');
        },
        onTaskCompleted: () => {
          throw new Error('hook failed too');
        },
      },
    });
    const task = await scheduler.create({
      sessionId: 'scheduled-1',
      prompt: 'hook check',
      type: 'interval',
      schedule: '1h',
      intervalSeconds: 3600,
      enabled: true,
      model,
      toolPolicyProfile: 'scheduled',
    });

    await scheduler.start();
    await scheduler.runNow(task.id);
    await waitFor(async () => (await scheduler.get(task.id))?.runCount === 1);

    const completed = await scheduler.get(task.id);
    expect(ran).toBe(true);
    expect(completed?.lastStatus).toBe('success');
    expect(completed?.lastError).toBeUndefined();
    await scheduler.stop();
  });

  it('does not unschedule a task when scoped deletion is denied', async () => {
    const scheduler = new PersistentTaskScheduler({
      store: new MemoryScheduledTaskStore(),
      lock: new MemorySchedulerLock(),
      runner: async () => {},
    });
    const task = await scheduler.create({
      sessionId: 'session-a',
      prompt: 'owned task',
      type: 'interval',
      schedule: '1h',
      intervalSeconds: 3600,
      enabled: true,
      model,
      toolPolicyProfile: 'scheduled',
    });

    await scheduler.start();
    await expect(scheduler.delete(task.id, { sessionId: 'session-b' })).resolves.toBe(false);
    await expect(scheduler.get(task.id, { sessionId: 'session-a' })).resolves.toBeDefined();
    await expect(scheduler.status()).resolves.toMatchObject({ scheduledTimerCount: 1 });
    await scheduler.stop();
  });

  it('starts only tasks owned by the configured session', async () => {
    const store = new MemoryScheduledTaskStore();
    const bootstrap = new PersistentTaskScheduler({
      store,
      lock: new MemorySchedulerLock(),
      runner: async () => {},
    });
    for (const sessionId of ['session-a', 'session-b']) {
      await bootstrap.create({
        sessionId,
        prompt: `${sessionId} task`,
        type: 'interval',
        schedule: '1h',
        intervalSeconds: 3600,
        enabled: true,
        model,
        toolPolicyProfile: 'scheduled',
      });
    }
    const scheduler = new PersistentTaskScheduler({
      store,
      lock: new MemorySchedulerLock(),
      runner: async () => {},
      scope: { sessionId: 'session-a' },
    });

    await scheduler.start();
    await expect(scheduler.status()).resolves.toMatchObject({
      taskCount: 1,
      scheduledTimerCount: 1,
    });
    await scheduler.stop();
  });

  it('queues file changes until startup recovery completes', async () => {
    await withFakeClock(async () => {
      const { owner, writer, store, notify, runner } = watchedSchedulers();
      const input = {
        type: 'interval' as const,
        schedule: '10s',
        intervalSeconds: 10,
        sessionId: 'a',
        prompt: 'existing',
        model,
        enabled: true,
        toolPolicyProfile: 'default',
      };
      const original = await writer.create(input);
      await vi.advanceTimersByTimeAsync(11000);
      let release!: (rows: ScheduledTask[]) => void;
      vi.spyOn(store, 'list').mockReturnValueOnce(
        new Promise((done) => {
          release = done;
        }),
      );
      const starting = owner.start();
      await vi.advanceTimersByTimeAsync(0);
      await writer.create({ ...input, prompt: 'new' });
      notify();
      await vi.advanceTimersByTimeAsync(5);
      const earlyRuns = runner.mock.calls.length;
      release([original]);
      await starting;
      try {
        expect(earlyRuns).toBe(0);
        await vi.advanceTimersByTimeAsync(10000);
        expect(runner).toHaveBeenCalledTimes(2);
        expect(await owner.get(original.id)).toMatchObject({ lastStatus: 'success', runCount: 1 });
      } finally {
        await owner.stop();
      }
    });
  });

  it('retries one failed refresh without another file change and stops on shutdown', async () => {
    await withFakeClock(async () => {
      const { owner, writer, store, notify, runner } = watchedSchedulers();
      await owner.start();
      try {
        await writer.create(fiveSecondInterval);
        const list = vi.spyOn(store, 'list').mockRejectedValueOnce(new Error('transient'));
        notify();
        await vi.advanceTimersByTimeAsync(0);
        expect(owner.hasPendingWork()).toBe(true);
        await vi.advanceTimersByTimeAsync(5000);
        expect(runner).toHaveBeenCalledOnce();
        list.mockRejectedValueOnce(new Error('transient'));
        notify();
        await vi.advanceTimersByTimeAsync(0);
        await owner.stop();
        list.mockClear();
        await vi.advanceTimersByTimeAsync(60000);
        expect(list).not.toHaveBeenCalled();
      } finally {
        await owner.stop();
      }
    });
  });

  it('aborts an in-flight refresh read on shutdown', async () => {
    const { owner, store, notify } = watchedSchedulers();
    await owner.start();
    const aborted = vi.fn();
    vi.spyOn(store, 'list').mockImplementationOnce(async (_scope, signal?: AbortSignal) => {
      if (signal)
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted();
              resolve();
            },
            { once: true },
          );
        });
      return [];
    });
    notify();
    await owner.stop();
    expect(aborted).toHaveBeenCalledOnce();
  });

  it('ignores superseded timers and snapshots, including edits during a failed read', async () => {
    await withFakeClock(async (now) => {
      const { store, runner, owner, writer, notify } = watchedSchedulers();
      await owner.start();
      try {
        const task = await owner.create({
          type: 'once',
          schedule: new Date(now + 1000).toISOString(),
          intervalSeconds: 0,
          sessionId: 'a',
          prompt: 'x',
          model,
          enabled: true,
          toolPolicyProfile: 'default',
        });
        const later = new Date(now + 60000).toISOString();
        await writer.update(task.id, { schedule: later });
        await vi.advanceTimersByTimeAsync(1000);
        expect(runner).not.toHaveBeenCalled();
        let resolve!: (rows: ScheduledTask[]) => void;
        vi.spyOn(store, 'list').mockReturnValueOnce(
          new Promise((done) => {
            resolve = done;
          }),
        );
        notify();
        await owner.update(task.id, { schedule: new Date(now + 30000).toISOString() });
        resolve([task]);
        await vi.advanceTimersByTimeAsync(0);
        expect(await owner.get(task.id)).toMatchObject({ enabled: true });
        expect((await owner.status()).scheduledTimerCount).toBe(1);
        let reject!: (error: Error) => void;
        vi.spyOn(store, 'list').mockReturnValueOnce(
          new Promise((_, fail) => {
            reject = fail;
          }),
        );
        notify();
        await writer.update(task.id, { enabled: false });
        notify();
        reject(Error('transient read failure'));
        await vi.advanceTimersByTimeAsync(0);
        expect((await owner.status()).scheduledTimerCount).toBe(0);
      } finally {
        await owner.stop();
      }
    });
  });

  const fiveSecondInterval = {
    type: 'interval',
    intervalSeconds: 5,
    schedule: '5s',
    prompt: 'x',
    model,
    enabled: true,
    sessionId: 'a',
    toolPolicyProfile: 'default',
  } as const;

  it.each([
    ['success', 1600, 10000],
    ['failure', 1600, 10000],
    ['overlap', 6600, 15000],
    ['manual', 1600, 5000],
  ] as const)('keeps interval cadence through %s and file notifications', async (mode, duration, next) => {
    await withFakeClock(async (now) => {
      const { runner, owner, notify } = watchedSchedulers();
      const times: number[] = [];
      runner.mockImplementation(async () => {
        times.push(Date.now() - now);
        if (times.length === 1) {
          await new Promise((resolve) => setTimeout(resolve, duration));
          if (mode === 'failure') throw new Error('fixture');
        }
      });
      await owner.start();
      try {
        const task = await owner.create(fiveSecondInterval);
        const first = mode === 'manual' ? 1000 : 5000;
        await vi.advanceTimersByTimeAsync(first);
        if (mode === 'manual') await owner.runNow(task.id);
        await vi.advanceTimersByTimeAsync(duration);
        notify();
        await vi.advanceTimersByTimeAsync(0);
        const saved = await owner.get(task.id);
        await vi.advanceTimersByTimeAsync(next - first - duration);
        expect(times).toEqual([first, next]);
        expect(saved?.nextRunAt).toBe(new Date(now + next).toISOString());
      } finally {
        await owner.stop();
      }
    });
  });

  it('ignores a completion notification arriving during the next interval run', async () => {
    await withFakeClock(async (now) => {
      const { owner, runner, notify } = watchedSchedulers();
      const times: number[] = [];
      runner.mockImplementation(async () => {
        times.push(Date.now() - now);
        if (times.length < 3) await new Promise((resolve) => setTimeout(resolve, 4950));
      });
      await owner.start();
      try {
        await owner.create(fiveSecondInterval);
        await vi.advanceTimersByTimeAsync(10100);
        notify();
        await vi.advanceTimersByTimeAsync(5000);
        expect(times).toEqual([5000, 10000, 15000]);
      } finally {
        await owner.stop();
      }
    });
  });

  it.each([
    ['fallback', 1],
    ['fallback', 2],
    ['atomic', 1],
    ['atomic', 2],
  ] as const)('keeps cadence with %s, %i slow writes', async (mode, slowWrites) => {
    await withFakeClock(async (now) => {
      const { owner, store, runner, notify } = watchedSchedulers(async () => {
        if (slowWrites === 2 && runner.mock.calls.length === 1)
          await new Promise((resolve) => setTimeout(resolve, 5200));
      });
      if (mode === 'atomic') {
        const modify: ScheduledTaskStore['modify'] = async (id, scope, change) => {
          const current = await store.get(id, scope);
          const next = current && change(current);
          return next && store.update(id, next, scope);
        };
        Object.assign(store, { modify });
      }
      const save = store.update.bind(store);
      let remaining = slowWrites;
      vi.spyOn(store, 'update').mockImplementation(async (...args) => {
        if (remaining && args[1].lastStatus === 'success') {
          remaining--;
          await new Promise((resolve) => setTimeout(resolve, 5100));
        }
        const saved = await save(...args);
        notify();
        return saved;
      });
      await owner.start();
      try {
        const task = await owner.create(fiveSecondInterval);
        const next = slowWrites === 1 ? 15000 : 20000;
        await vi.advanceTimersByTimeAsync(next - 4500);
        notify();
        await vi.advanceTimersByTimeAsync(0);
        expect((await store.get(task.id))?.nextRunAt).toBe(new Date(now + next).toISOString());
        await vi.advanceTimersByTimeAsync(4500);
        expect(runner).toHaveBeenCalledTimes(2);
      } finally {
        await owner.stop();
      }
    });
  });

  it('does not write a late interval correction after shutdown', async () => {
    await withFakeClock(async () => {
      const { owner, store } = watchedSchedulers();
      const save = store.update.bind(store);
      const get = store.get.bind(store);
      let release!: () => void;
      const update = vi.spyOn(store, 'update').mockImplementation(async (...args) => {
        if (args[1].lastStatus === 'success') {
          await new Promise((resolve) => setTimeout(resolve, 5100));
          const saved = await save(...args);
          vi.spyOn(store, 'get').mockImplementationOnce(async (...read) => {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return get(...read);
          });
          return saved;
        }
        return save(...args);
      });
      await owner.start();
      await owner.create(fiveSecondInterval);
      await vi.advanceTimersByTimeAsync(10100);
      await owner.stop();
      update.mockClear();
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(update).not.toHaveBeenCalled();
    });
  });

  it('advances the stored deadline on every tick without a file watcher', async () => {
    await withFakeClock(async (now) => {
      const owner = new PersistentTaskScheduler({
        store: new MemoryScheduledTaskStore(),
        lock: new MemorySchedulerLock(),
        runner: async () => {},
      });
      await owner.start();
      try {
        const task = await owner.create(fiveSecondInterval);
        await vi.advanceTimersByTimeAsync(10000);
        const saved = await owner.get(task.id);
        expect(saved?.runCount).toBe(2);
        expect(saved?.nextRunAt).toBe(new Date(now + 15000).toISOString());
      } finally {
        await owner.stop();
      }
    });
  });

  it('keeps an external deadline when a manual run beats the file notification', async () => {
    await withFakeClock(async (now) => {
      const { runner, owner, writer, notify } = watchedSchedulers();
      await owner.start();
      try {
        const task = await owner.create(fiveSecondInterval);
        await vi.advanceTimersByTimeAsync(3000);
        await writer.update(task.id, { schedule: '10s', intervalSeconds: 10 });
        await owner.runNow(task.id);
        await vi.advanceTimersByTimeAsync(0);
        expect((await owner.get(task.id))?.nextRunAt).toBe(new Date(now + 13000).toISOString());
        notify();
        await vi.advanceTimersByTimeAsync(9999);
        expect(runner).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(runner).toHaveBeenCalledTimes(2);
      } finally {
        await owner.stop();
      }
    });
  });

  it('starts a fresh interval when the scheduler restarts', async () => {
    await withFakeClock(async () => {
      const { runner, owner, writer } = watchedSchedulers();
      await writer.create(fiveSecondInterval);
      await owner.start();
      await owner.stop();
      await vi.advanceTimersByTimeAsync(3000);
      await owner.start();
      try {
        await vi.advanceTimersByTimeAsync(4999);
        expect(runner).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(runner).toHaveBeenCalledOnce();
      } finally {
        await owner.stop();
      }
    });
  });

  it('uses the advertised interval deadline after an external edit and delayed save', async () => {
    await withFakeClock(async (now) => {
      const { runner, owner, writer, notify } = watchedSchedulers();
      await owner.start();
      try {
        const task = await owner.create({
          type: 'interval',
          schedule: '10s',
          intervalSeconds: 10,
          sessionId: 'a',
          prompt: 'x',
          model,
          enabled: true,
          toolPolicyProfile: 'default',
        });
        await vi.advanceTimersByTimeAsync(5000);
        const edited = await writer.update(task.id, { prompt: 'new' });
        await vi.advanceTimersByTimeAsync(1000);
        notify();
        await vi.advanceTimersByTimeAsync(Date.parse(edited!.nextRunAt!) - Date.now() - 1);
        expect(runner).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(runner).toHaveBeenCalledOnce();
        expect(Date.now()).toBe(now + 15000);
      } finally {
        await owner.stop();
      }
    });
  });

  it.each([
    'success',
    'error',
  ] as const)('records %s after 25 pause and resume changes', async (result) => {
    await withPendingOneShot(result, async ({ writer, task, finish }) => {
      for (let i = 0; i < 25; i++) await writer.update(task.id, { enabled: i % 2 !== 0 });
      const stored = await finish();
      expect(stored?.lastStatus).toBe(result);
      expect(stored?.enabled).toBe(false);
      expect(stored?.runHistory).toHaveLength(25);
      expect(stored?.runHistory?.[0]?.status).toBe(result);
      expect(stored?.runHistory?.at(-1)?.status).toBe('paused');
    });
  });

  it('keeps the newest running entry when an orphan precedes it', () => {
    const active = createTaskHistoryEntry('running');
    let entries = [createTaskHistoryEntry('running'), active];
    for (let i = 0; i < 26; i++) {
      entries = appendTaskHistory(entries, createTaskHistoryEntry(i % 2 ? 'resumed' : 'paused'));
    }
    expect(entries).toHaveLength(25);
    expect(entries.filter((entry) => entry.status === 'running')).toEqual([active]);
  });

  it('keeps a manual run through its own deadline and a watcher refresh', async () => {
    await withPendingOneShot('success', async ({ notify, finish }) => {
      await vi.advanceTimersByTimeAsync(60000);
      notify();
      await vi.advanceTimersByTimeAsync(0);
      expect(await finish()).toMatchObject({ enabled: false, lastStatus: 'success', runCount: 1 });
    });
  });

  it.each([
    2, 3, 4,
  ])('recovers an expired claim without file changes after %i failed writes', async (failures) => {
    await withPendingOneShot('success', async ({ store, task, finish, runner }) => {
      await vi.advanceTimersByTimeAsync(60000);
      const update = vi.spyOn(store, 'update');
      for (let i = 0; i < failures; i++)
        update.mockRejectedValueOnce(new Error('storage unavailable'));
      const initial = await finish();
      if (failures === 2) expect(initial?.lastStatus).toBe('error');
      await vi.advanceTimersByTimeAsync(30000);
      expect(runner).toHaveBeenCalledOnce();
      const stored = await store.get(task.id);
      expect(stored).toMatchObject({ enabled: false, lastStatus: 'error', runCount: 0 });
      expect(stored?.runHistory?.some((entry) => entry.status === 'running')).toBe(false);
    });
  });

  it('preserves a replacement schedule while retrying a failed status write', async () => {
    await withPendingOneShot('success', async ({ store, writer, task, finish, notify, runner }) => {
      await vi.advanceTimersByTimeAsync(60000);
      const update = vi.spyOn(store, 'update');
      for (let i = 0; i < 3; i++) update.mockRejectedValueOnce(new Error('storage unavailable'));
      await finish();
      const later = new Date(Date.now() + 5000).toISOString();
      await writer.update(task.id, { schedule: later });
      notify();
      await vi.advanceTimersByTimeAsync(1500);
      expect(await store.get(task.id)).toMatchObject({
        enabled: true,
        schedule: later,
        lastStatus: 'error',
      });
      await vi.advanceTimersByTimeAsync(3500);
      expect(runner).toHaveBeenCalledTimes(2);
      expect(await store.get(task.id)).toMatchObject({
        enabled: false,
        lastStatus: 'success',
        runCount: 1,
      });
    });
  });

  it.each([
    ['once', true],
    ['interval', true],
    ['cron', true],
    ['interval', false],
    ['cron', false],
  ] as const)('preserves the next %s deadline after write failures (manual=%s)', async (type, manual) => {
    await withFakeClock(async (now) => {
      const { owner, store, runner } = watchedSchedulers();
      await owner.start();
      try {
        const schedule =
          type === 'once'
            ? new Date(now + 60000).toISOString()
            : type === 'interval'
              ? '60s'
              : '* * * * *';
        const task = await owner.create({
          type,
          schedule,
          intervalSeconds: 60,
          sessionId: 'a',
          prompt: 'x',
          model,
          enabled: true,
          toolPolicyProfile: 'default',
        });
        runner.mockImplementationOnce(async () => {
          const update = vi.spyOn(store, 'update');
          for (let i = 0; i < 3; i++)
            update.mockRejectedValueOnce(new Error('storage unavailable'));
        });
        if (manual) await owner.runNow(task.id);
        else await vi.advanceTimersByTimeAsync(60000);
        await vi.advanceTimersByTimeAsync(2000);
        expect(await owner.get(task.id)).toMatchObject({
          enabled: true,
          lastStatus: 'error',
          nextRunAt: new Date(now + (manual ? 60000 : 120000)).toISOString(),
        });
        await vi.advanceTimersByTimeAsync(58000);
        expect(runner).toHaveBeenCalledTimes(2);
        expect(await owner.get(task.id)).toMatchObject({ lastStatus: 'success', runCount: 1 });
      } finally {
        await owner.stop();
      }
    });
  });

  it('closes a pending failed run before a new claim replaces its recovery timer', async () => {
    await withPendingOneShot('success', async ({ owner, store, task, finish }) => {
      const update = vi.spyOn(store, 'update');
      for (let i = 0; i < 3; i++) update.mockRejectedValueOnce(new Error('storage unavailable'));
      await finish();
      await owner.runNow(task.id);
      await vi.advanceTimersByTimeAsync(1500);
      const stored = await owner.get(task.id);
      expect(stored?.runHistory?.map((entry) => entry.status)).toEqual(['error', 'success']);
      expect(stored?.runCount).toBe(1);
    });
  });

  it.each(['read', 'write'])('handles cancellation during a fallback %s', async (phase) => {
    await withFakeClock(async () => {
      const { store, writer } = watchedSchedulers();
      const task = await writer.create({
        type: 'interval',
        intervalSeconds: 60,
        schedule: '60s',
        sessionId: 'a',
        prompt: 'original',
        model,
        enabled: true,
        toolPolicyProfile: 'default',
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const get = store.get.bind(store);
      const save = store.update.bind(store);
      const update = vi.spyOn(store, 'update');
      if (phase === 'read') {
        vi.spyOn(store, 'get').mockImplementationOnce(async (...args) => {
          await gate;
          return get(...args);
        });
      } else {
        update.mockImplementationOnce(async (...args) => {
          await gate;
          return save(...args);
        });
      }
      const controller = new AbortController();
      const aborted = vi.fn();
      const first = writer
        .update(task.id, { prompt: 'changed' }, {}, controller.signal)
        .catch(aborted);
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      const next = writer.update(task.id, { name: 'later' });
      await vi.advanceTimersByTimeAsync(0);
      const earlyAborts = aborted.mock.calls.length;
      const earlyWrites = update.mock.calls.length;
      release();
      const [result, latest] = await Promise.all([first, next]);
      expect(earlyAborts).toBe(phase === 'read' ? 1 : 0);
      expect(earlyWrites).toBe(phase === 'read' ? 0 : 1);
      if (phase === 'read') expect(aborted).toHaveBeenCalledWith(controller.signal.reason);
      else expect(result).toMatchObject({ prompt: 'changed' });
      expect(latest).toMatchObject({
        name: 'later',
        prompt: phase === 'read' ? 'original' : 'changed',
      });
    });
  });

  it('serializes a delayed fallback recovery write with a new claim', async () => {
    await withPendingOneShot('success', async ({ owner, store, writer, task, finish, runner }) => {
      await vi.advanceTimersByTimeAsync(60000);
      const save = store.update.bind(store);
      const update = vi.spyOn(store, 'update');
      for (let i = 0; i < 3; i++) update.mockRejectedValueOnce(new Error('storage unavailable'));
      await finish();
      await writer.update(task.id, { schedule: new Date(Date.now() + 60000).toISOString() });
      let release!: () => void;
      update.mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return save(...args);
      });
      await vi.advanceTimersByTimeAsync(1000);
      const controller = new AbortController();
      const aborted = vi.fn();
      const cancelled = [
        writer.update(task.id, { prompt: 'cancelled' }, {}, controller.signal),
        writer.delete(task.id, {}, controller.signal),
      ].map((operation) => operation.catch(aborted));
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      const rejectedBeforeRelease = aborted.mock.calls.length;
      await owner.runNow(task.id);
      await vi.advanceTimersByTimeAsync(0);
      const dispatchedBeforeRelease = runner.mock.calls.length;
      release();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all(cancelled);
      expect(rejectedBeforeRelease).toBe(2);
      expect(aborted.mock.calls).toEqual([[controller.signal.reason], [controller.signal.reason]]);
      expect(dispatchedBeforeRelease).toBe(1);
      expect((await owner.get(task.id))?.prompt).toBe(task.prompt);
      expect(runner).toHaveBeenCalledTimes(2);
      expect(await owner.get(task.id)).toMatchObject({
        lastStatus: 'success',
        runCount: 1,
        enabled: false,
      });
    });
  });

  it('clears pending result recovery only after a successful delete', async () => {
    await withPendingOneShot('success', async ({ owner, store, task, finish }) => {
      await vi.advanceTimersByTimeAsync(60000);
      vi.spyOn(store, 'update').mockRejectedValue(new Error('storage unavailable'));
      await finish();
      expect(await owner.delete(task.id, { sessionId: 'other' })).toBe(false);
      expect(owner.hasPendingWork()).toBe(true);
      expect(await owner.delete(task.id)).toBe(true);
      expect(owner.hasPendingWork()).toBe(false);
    });
  });

  it('does not restart recovery when its first write fails after external deletion', async () => {
    await withPendingOneShot('success', async ({ owner, store, task, notify, finish }) => {
      await vi.advanceTimersByTimeAsync(60000);
      let rejectWrite!: (error: Error) => void;
      vi.spyOn(store, 'update')
        .mockRejectedValueOnce(new Error('storage unavailable'))
        .mockRejectedValueOnce(new Error('storage unavailable'))
        .mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              rejectWrite = reject;
            }),
        );
      await finish();
      await store.delete(task.id);
      notify();
      await vi.advanceTimersByTimeAsync(0);
      rejectWrite(new Error('late failure'));
      await vi.advanceTimersByTimeAsync(0);
      expect(owner.hasPendingWork()).toBe(false);
    });
  });

  it('retains recovery on external pause and drops it on external deletion', async () => {
    await withPendingOneShot('success', async ({ owner, writer, store, task, notify, finish }) => {
      await vi.advanceTimersByTimeAsync(60000);
      const update = vi.spyOn(store, 'update').mockRejectedValue(new Error('storage unavailable'));
      await finish();
      update.mockRestore();
      await writer.update(task.id, { enabled: false });
      notify();
      await vi.advanceTimersByTimeAsync(0);
      expect(owner.hasPendingWork()).toBe(true);
      await writer.delete(task.id);
      notify();
      await vi.advanceTimersByTimeAsync(0);
      expect(owner.hasPendingWork()).toBe(false);
    });
  });

  it('cancels pending result recovery on shutdown', async () => {
    await withPendingOneShot('success', async ({ owner, store, finish }) => {
      await vi.advanceTimersByTimeAsync(60000);
      const update = vi.spyOn(store, 'update').mockRejectedValue(new Error('storage unavailable'));
      await finish();
      expect(owner.hasPendingWork()).toBe(true);
      await owner.stop();
      update.mockClear();
      await vi.advanceTimersByTimeAsync(60000);
      expect(update).not.toHaveBeenCalled();
    });
  });

  it('marks a replacement one-shot as missed after the original finishes', async () => {
    await withPendingOneShot('success', async ({ writer, task, notify, finish }) => {
      await writer.update(task.id, { schedule: new Date(Date.now() + 1000).toISOString() });
      notify();
      await vi.advanceTimersByTimeAsync(1100);
      notify();
      await vi.advanceTimersByTimeAsync(0);
      expect(await finish()).toMatchObject({
        enabled: false,
        lastStatus: 'error',
        lastError: expect.stringContaining('in the past'),
        runCount: 1,
      });
    });
  });

  it('ignores interval metadata when triggering a one-shot', async () => {
    await withFakeClock(async (now) => {
      const { runner, owner, store } = watchedSchedulers();
      await owner.start();
      try {
        const task = await owner.create({
          type: 'once',
          schedule: new Date(now + 1000).toISOString(),
          intervalSeconds: 1,
          sessionId: 'a',
          prompt: 'x',
          model,
          enabled: true,
          toolPolicyProfile: 'default',
        });
        await store.update(task.id, { ...task, intervalSeconds: 5 });
        await vi.advanceTimersByTimeAsync(1000);
        expect(runner).toHaveBeenCalledOnce();
      } finally {
        await owner.stop();
      }
    });
  });

  it('does not dispatch when the owner stops during the start hook', async () => {
    const store = new MemoryScheduledTaskStore();
    const runner = vi.fn(async () => {});
    const scheduler = new PersistentTaskScheduler({
      store,
      runner,
      lock: new MemorySchedulerLock(),
      hooks: {
        onTaskStarted: async () => {
          await scheduler.stop();
        },
      },
    });
    await scheduler.start();
    const task = await scheduler.create({
      type: 'interval',
      schedule: '1h',
      intervalSeconds: 3600,
      sessionId: 'a',
      prompt: 'x',
      model,
      enabled: true,
      toolPolicyProfile: 'default',
    });
    await scheduler.runNow(task.id);
    await waitFor(async () => !(await scheduler.status()).runningTaskIds.length);
    expect(runner).not.toHaveBeenCalled();
  });

  // Node's timer limit: a longer delay fires after 1 ms.
  const maxTimerDelayMs = 2_147_483_647;
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;

  it.each([
    ['just under the timer limit', maxTimerDelayMs - 1],
    ['at the timer limit', maxTimerDelayMs],
    ['just over the timer limit', maxTimerDelayMs + 1],
    ['thirty days away', thirtyDaysMs],
  ])('runs a once task %s at its advertised time, not before', async (_label, delayMs) => {
    await withFakeClock(async (now) => {
      const runs: number[] = [];
      const scheduler = await startedScheduler(runs, {
        type: 'once',
        schedule: new Date(now + delayMs).toISOString(),
        intervalSeconds: 0,
      });
      const [task] = await scheduler.list();
      expect(task?.nextRunAt).toBe(new Date(now + delayMs).toISOString());

      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(runs).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toEqual([now + delayMs]);
      await scheduler.stop();
    });
  });

  it.each([
    ['just under the timer limit', Math.floor(maxTimerDelayMs / 1000)],
    ['just over the timer limit', Math.ceil(maxTimerDelayMs / 1000)],
    ['of thirty days', thirtyDaysMs / 1000],
  ])('runs an interval task %s at each advertised time, not before', async (_label, seconds) => {
    await withFakeClock(async (now) => {
      const intervalMs = seconds * 1000;
      const runs: number[] = [];
      const scheduler = await startedScheduler(runs, {
        type: 'interval',
        schedule: `${seconds}s`,
        intervalSeconds: seconds,
      });
      const [task] = await scheduler.list();
      expect(task?.nextRunAt).toBe(new Date(now + intervalMs).toISOString());

      await vi.advanceTimersByTimeAsync(intervalMs - 1);
      expect(runs).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toEqual([now + intervalMs]);
      expect((await scheduler.list())[0]?.nextRunAt).toBe(
        new Date(now + 2 * intervalMs).toISOString(),
      );
      await vi.advanceTimersByTimeAsync(intervalMs - 1);
      expect(runs).toEqual([now + intervalMs]);
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toEqual([now + intervalMs, now + 2 * intervalMs]);
      await scheduler.stop();
    });
  });

  it('does not replay missed intervals after a forward clock adjustment', async () => {
    await withFakeClock(async (now) => {
      const runs: number[] = [];
      const scheduler = await startedScheduler(runs, {
        type: 'interval',
        schedule: '30d',
        intervalSeconds: thirtyDaysMs / 1000,
      });
      try {
        vi.setSystemTime(now + 3 * thirtyDaysMs);
        await vi.advanceTimersByTimeAsync(maxTimerDelayMs + 10);
        expect(runs).toHaveLength(1);
        const nextRunAt = Date.parse((await scheduler.list())[0]?.nextRunAt ?? '');
        await vi.advanceTimersByTimeAsync(nextRunAt - Date.now() - 1);
        expect(runs).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(runs).toHaveLength(2);
        expect(runs[1]! - runs[0]!).toBe(thirtyDaysMs);
      } finally {
        await scheduler.stop();
      }
    });
  });

  it('leaves a cron task a year away to croner, which waits in short steps', async () => {
    await withFakeClock(async (now) => {
      const runs: number[] = [];
      const scheduler = await startedScheduler(runs, {
        type: 'cron',
        schedule: '0 0 1 1 *',
        intervalSeconds: 0,
      });
      const nextRunAt = Date.parse((await scheduler.list())[0]?.nextRunAt ?? '');
      expect(nextRunAt - now).toBeGreaterThan(maxTimerDelayMs);

      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(runs).toEqual([]);
      await scheduler.stop();
    });
  });
});

async function withPendingOneShot(
  result: 'success' | 'error',
  test: (fixture: {
    owner: PersistentTaskScheduler;
    store: MemoryScheduledTaskStore;
    runner: ReturnType<typeof watchedSchedulers>['runner'];
    writer: PersistentTaskScheduler;
    task: ScheduledTask;
    notify: () => void;
    finish: () => Promise<ScheduledTask | undefined>;
  }) => Promise<void>,
) {
  await withFakeClock(async (now) => {
    const { runner, owner, writer, notify, store } = watchedSchedulers();
    let release!: () => void;
    runner.mockImplementationOnce(async () => {
      await new Promise<void>((done) => {
        release = done;
      });
      if (result === 'error') throw new Error('fixture');
    });
    await owner.start();
    try {
      const task = await owner.create({
        type: 'once',
        schedule: new Date(now + 60000).toISOString(),
        intervalSeconds: 0,
        sessionId: 'a',
        prompt: 'x',
        model,
        enabled: true,
        toolPolicyProfile: 'default',
      });
      await owner.runNow(task.id);
      await vi.advanceTimersByTimeAsync(0);
      await test({
        owner,
        runner,
        store,
        writer,
        task,
        notify,
        async finish() {
          release();
          await vi.advanceTimersByTimeAsync(0);
          expect(runner).toHaveBeenCalledOnce();
          return owner.get(task.id);
        },
      });
    } finally {
      await owner.stop();
    }
  });
}

function watchedSchedulers(onTaskCompleted = async () => {}) {
  let notify!: () => void;
  const store = Object.assign(new MemoryScheduledTaskStore(), {
    watch(listener: () => void) {
      notify = listener;
      return () => {};
    },
  });
  const runner = vi.fn(async () => {});
  const owner = new PersistentTaskScheduler({
    store,
    runner,
    lock: new MemorySchedulerLock(),
    hooks: { onTaskCompleted },
  });
  const writer = new PersistentTaskScheduler({
    store,
    runner,
    lock: new MemorySchedulerLock(),
  });
  return { store, runner, owner, writer, notify: () => notify() };
}

class MemoryScheduledTaskStore implements ScheduledTaskStore {
  readonly tasks = new Map<string, ScheduledTask>();

  async list(scope: TaskSchedulerScope = {}): Promise<ScheduledTask[]> {
    return [...this.tasks.values()].filter((task) => matchesScheduledTaskScope(task, scope));
  }

  async get(taskId: string, scope: TaskSchedulerScope = {}): Promise<ScheduledTask | undefined> {
    const task = this.tasks.get(taskId);
    return task && matchesScheduledTaskScope(task, scope) ? task : undefined;
  }

  async create(task: ScheduledTask): Promise<ScheduledTask> {
    this.tasks.set(task.id, task);
    return task;
  }

  async update(
    taskId: string,
    task: ScheduledTask,
    scope: TaskSchedulerScope = {},
  ): Promise<ScheduledTask | undefined> {
    if (!(await this.get(taskId, scope))) {
      return undefined;
    }
    this.tasks.set(taskId, task);
    return task;
  }

  async delete(taskId: string, scope: TaskSchedulerScope = {}): Promise<boolean> {
    if (!(await this.get(taskId, scope))) {
      return false;
    }
    return this.tasks.delete(taskId);
  }
}

class MemorySchedulerLock implements SchedulerLock {
  readonly path = 'memory:scheduler';
  private locked = false;

  acquire(): boolean {
    if (this.locked) {
      return false;
    }
    this.locked = true;
    return true;
  }

  release(): void {
    this.locked = false;
  }

  isAcquired(): boolean {
    return this.locked;
  }

  holderPid(): number | undefined {
    return this.locked ? process.pid : undefined;
  }
}

async function withFakeClock(test: (now: number) => Promise<void>): Promise<void> {
  const now = Date.parse('2026-01-02T00:00:00.000Z');
  vi.useFakeTimers({ now });
  try {
    await test(now);
  } finally {
    vi.useRealTimers();
  }
}

async function startedScheduler(
  runs: number[],
  schedule: Pick<ScheduledTask, 'type' | 'schedule' | 'intervalSeconds'>,
): Promise<PersistentTaskScheduler> {
  const scheduler = new PersistentTaskScheduler({
    store: new MemoryScheduledTaskStore(),
    lock: new MemorySchedulerLock(),
    runner: async () => {
      runs.push(Date.now());
    },
  });
  await scheduler.create({
    sessionId: 'scheduled-1',
    prompt: 'long wait',
    ...schedule,
    enabled: true,
    model,
    toolPolicyProfile: 'scheduled',
  });
  await scheduler.start();
  return scheduler;
}

async function waitFor(assertion: () => boolean | Promise<boolean>): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 1000) {
    if (await assertion()) {
      return;
    }
    await delay(10);
  }
  throw new Error('Timed out waiting for assertion');
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
