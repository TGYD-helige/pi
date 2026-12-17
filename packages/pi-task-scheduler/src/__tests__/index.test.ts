import { describe, expect, it, vi } from 'vitest';
import {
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

  it('records missed interval runs and reschedules by default skip policy', async () => {
    await withFakeClock(async (now) => {
      const store = new MemoryScheduledTaskStore();
      const task = seedOverdueTask(store, now, {
        type: 'interval',
        schedule: '1h',
        intervalSeconds: 3600,
        nextRunAt: new Date(now - 3600_000).toISOString(),
      });
      const runner = vi.fn(async () => {});
      const scheduler = new PersistentTaskScheduler({
        store,
        lock: new MemorySchedulerLock(),
        runner,
      });
      await scheduler.start();
      expect(runner).not.toHaveBeenCalled();
      const stored = store.tasks.get(task.id)!;
      expect(stored.lastStatus).toBe('missed');
      expect(stored.runHistory?.at(-1)).toMatchObject({
        status: 'missed',
        message: expect.stringContaining(task.nextRunAt!),
      });
      expect(Date.parse(stored.nextRunAt ?? '')).toBeGreaterThan(now);
      expect(scheduler.isActive()).toBe(true);
      await scheduler.stop();
    });
  });

  it('runs an overdue task exactly once under run-once and records missed history', async () => {
    await withFakeClock(async (now) => {
      const store = new MemoryScheduledTaskStore();
      const overdue = new Date(now - 3 * 3600_000).toISOString();
      const task = seedOverdueTask(store, now, {
        type: 'interval',
        schedule: '1h',
        intervalSeconds: 3600,
        nextRunAt: overdue,
      });
      const runner = vi.fn(async () => {});
      const scheduler = new PersistentTaskScheduler({
        store,
        lock: new MemorySchedulerLock(),
        runner,
        missedRunPolicy: 'run-once',
      });
      await scheduler.start();
      expect(runner).toHaveBeenCalledTimes(1);
      const stored = store.tasks.get(task.id)!;
      expect(stored.runCount).toBe(1);
      expect(stored.runHistory?.some((entry) => entry.status === 'missed')).toBe(true);
      expect(stored.runHistory?.at(-1)?.status).toBe('success');
      expect(Date.parse(stored.nextRunAt ?? '')).toBeGreaterThan(now);
      await scheduler.stop();
    });
  });

  it('handles overdue once tasks under skip and run-once', async () => {
    await withFakeClock(async (now) => {
      const past = new Date(now - 60_000).toISOString();
      for (const policy of ['skip', 'run-once'] as const) {
        const store = new MemoryScheduledTaskStore();
        const task = seedOverdueTask(store, now, {
          type: 'once',
          schedule: past,
          nextRunAt: past,
        });
        const runner = vi.fn(async () => {});
        const scheduler = new PersistentTaskScheduler({
          store,
          lock: new MemorySchedulerLock(),
          runner,
          missedRunPolicy: policy,
        });
        await scheduler.start();
        const stored = store.tasks.get(task.id)!;
        if (policy === 'skip') {
          expect(runner).not.toHaveBeenCalled();
          expect(stored.enabled).toBe(false);
          expect(stored.lastStatus).toBe('missed');
          expect(stored.runHistory?.at(-1)?.status).toBe('missed');
        } else {
          expect(runner).toHaveBeenCalledTimes(1);
          expect(stored.enabled).toBe(false);
          expect(stored.lastStatus).toBe('success');
          expect(stored.runHistory?.some((entry) => entry.status === 'missed')).toBe(true);
        }
        await scheduler.stop();
      }
    });
  });

  it('does not catch up disabled tasks, standby instances, or interrupted tasks', async () => {
    await withFakeClock(async (now) => {
      const store = new MemoryScheduledTaskStore();
      const disabled = seedOverdueTask(store, now, {
        id: 'disabled',
        enabled: false,
        nextRunAt: new Date(now - 3600_000).toISOString(),
      });
      const interrupted = seedOverdueTask(store, now, {
        id: 'interrupted',
        lastStatus: 'running',
        nextRunAt: new Date(now - 3600_000).toISOString(),
        runHistory: [
          {
            id: 'running-entry',
            status: 'running',
            createdAt: new Date(now - 7200_000).toISOString(),
          },
        ],
      });
      const lock = new MemorySchedulerLock();
      const runner = vi.fn(async () => {});
      const leader = new PersistentTaskScheduler({
        store,
        lock,
        runner,
        missedRunPolicy: 'run-once',
      });
      const standby = new PersistentTaskScheduler({
        store,
        lock,
        runner,
        missedRunPolicy: 'run-once',
      });
      await leader.start();
      await standby.start();
      expect(standby.isActive()).toBe(false);
      expect(runner).not.toHaveBeenCalled();
      expect(store.tasks.get('disabled')?.runHistory ?? []).toHaveLength(0);
      expect(store.tasks.get('interrupted')?.lastStatus).toBe('error');
      expect(store.tasks.get('interrupted')?.lastError).toContain('interrupted');
      await leader.stop();
    });
  });

  it('falls back to skip with a warning for an invalid missed policy', async () => {
    await withFakeClock(async (now) => {
      const store = new MemoryScheduledTaskStore();
      const task = seedOverdueTask(store, now, {
        nextRunAt: new Date(now - 3600_000).toISOString(),
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const runner = vi.fn(async () => {});
      const scheduler = new PersistentTaskScheduler({
        store,
        lock: new MemorySchedulerLock(),
        runner,
        missedRunPolicy: 'run-all' as never,
      });
      await scheduler.start();
      expect(runner).not.toHaveBeenCalled();
      expect(store.tasks.get(task.id)?.lastStatus).toBe('missed');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('missedRunPolicy'));
      await scheduler.stop();
      warn.mockRestore();
    });
  });
});

function seedOverdueTask(
  store: MemoryScheduledTaskStore,
  now: number,
  overrides: Partial<ScheduledTask> = {},
): ScheduledTask {
  const createdAt = new Date(now - 7200_000).toISOString();
  const task: ScheduledTask = {
    id: 'overdue-task',
    sessionId: 'scheduled-1',
    prompt: 'catch up',
    type: 'interval',
    schedule: '1h',
    intervalSeconds: 3600,
    enabled: true,
    model,
    toolPolicyProfile: 'scheduled',
    createdAt,
    updatedAt: createdAt,
    nextRunAt: new Date(now - 3600_000).toISOString(),
    runCount: 0,
    runHistory: [],
    ...overrides,
  };
  store.tasks.set(task.id, task);
  return task;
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
