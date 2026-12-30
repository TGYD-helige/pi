import { randomUUID } from 'node:crypto';
import { describeToolError } from '@amaster.ai/pi-shared';
import { Cron } from 'croner';
import { serializeWrite } from './write-queue.js';

export type ScheduledTaskType = 'cron' | 'once' | 'interval';
export type ScheduledTaskStatus = 'success' | 'error' | 'running';
export type ScheduledTaskModelConfig = {
  provider: string;
  model: string;
  thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  authProfileId?: string;
  reasoning?: boolean;
};
export type ScheduledTaskRunHistoryEntry = {
  id: string;
  status: ScheduledTaskStatus | 'paused' | 'resumed';
  createdAt: string;
  sessionId?: string;
  message?: string;
};

export type ScheduledTaskRunContext = {
  historyEntryId: string;
  sessionId: string;
  startedAt: string;
};

export type ScheduledTask = {
  id: string;
  tenantId?: string;
  userId?: string;
  workspaceId?: string;
  sessionId: string;
  name?: string;
  prompt: string;
  type: ScheduledTaskType;
  schedule: string;
  intervalSeconds: number;
  enabled: boolean;
  model: ScheduledTaskModelConfig;
  toolPolicyProfile: string;
  workspaceDir?: string;
  description?: string;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  nextRunAt?: string;
  runCount: number;
  timeoutMs?: number;
  lastStatus?: ScheduledTaskStatus;
  lastError?: string;
  runHistory?: ScheduledTaskRunHistoryEntry[];
};

export type ScheduledTaskCreateInput = Omit<
  ScheduledTask,
  | 'id'
  | 'createdAt'
  | 'updatedAt'
  | 'nextRunAt'
  | 'runCount'
  | 'lastStatus'
  | 'lastRunAt'
  | 'lastError'
  | 'runHistory'
>;

export type ScheduledTaskUpdate = Partial<
  Omit<
    ScheduledTask,
    | 'id'
    | 'tenantId'
    | 'userId'
    | 'workspaceId'
    | 'createdAt'
    | 'updatedAt'
    | 'lastRunAt'
    | 'lastError'
    | 'nextRunAt'
    | 'runCount'
    | 'lastStatus'
    | 'runHistory'
    | 'name'
    | 'description'
    | 'workspaceDir'
  >
> & {
  name?: string | undefined;
  description?: string | undefined;
  workspaceDir?: string | undefined;
};

export type TaskSchedulerStatus = {
  active: boolean;
  pid: number;
  taskCount: number;
  scheduledTimerCount: number;
  scheduledCronCount: number;
  runningTaskIds: string[];
  lock: {
    path: string;
    acquired: boolean;
    holderPid?: number;
  };
};

export type TaskSchedulerScope = {
  tenantId?: string;
  userId?: string;
  sessionId?: string;
};

export interface TaskScheduler {
  /** Resolve omitted schedule fields against the latest task during update. */
  readonly acceptsPartialSchedule?: true;
  list(scope?: TaskSchedulerScope): Promise<ScheduledTask[]>;
  get(taskId: string, scope?: TaskSchedulerScope): Promise<ScheduledTask | undefined>;
  status(): Promise<TaskSchedulerStatus>;
  isActive(): boolean;
  create(input: ScheduledTaskCreateInput, signal?: AbortSignal): Promise<ScheduledTask>;
  update(
    taskId: string,
    input: ScheduledTaskUpdate,
    scope?: TaskSchedulerScope,
    signal?: AbortSignal,
  ): Promise<ScheduledTask | undefined>;
  delete(taskId: string, scope?: TaskSchedulerScope, signal?: AbortSignal): Promise<boolean>;
  runNow(
    taskId: string,
    scope?: TaskSchedulerScope,
    signal?: AbortSignal,
  ): Promise<ScheduledTask | undefined>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type TaskChange = (current: ScheduledTask) => ScheduledTask | undefined;

export interface ScheduledTaskStore {
  /** Apply a change to the latest scoped task under the store's write lock. */
  modify?(
    id: string,
    scope: TaskSchedulerScope,
    change: TaskChange,
    signal?: AbortSignal,
  ): Promise<ScheduledTask | undefined>;
  watch?(listener: () => void): () => void;
  list(scope?: TaskSchedulerScope, signal?: AbortSignal): Promise<ScheduledTask[]>;
  get(taskId: string, scope?: TaskSchedulerScope): Promise<ScheduledTask | undefined>;
  create(task: ScheduledTask, signal?: AbortSignal): Promise<ScheduledTask>;
  update(
    taskId: string,
    task: ScheduledTask,
    scope?: TaskSchedulerScope,
  ): Promise<ScheduledTask | undefined>;
  delete(taskId: string, scope?: TaskSchedulerScope, signal?: AbortSignal): Promise<boolean>;
}

export interface SchedulerLock {
  readonly path: string;
  acquire(): boolean | Promise<boolean>;
  release(): void | Promise<void>;
  isAcquired(): boolean;
  holderPid(): number | undefined | Promise<number | undefined>;
  extend?(): boolean | Promise<boolean>;
}

export type ScheduledTaskRunner = (
  task: ScheduledTask,
  run: ScheduledTaskRunContext,
) => Promise<void>;

export type TaskSchedulerRunEvent = {
  task: ScheduledTask;
  run: ScheduledTaskRunContext;
  timestamp: string;
};

export type TaskSchedulerFailureEvent = TaskSchedulerRunEvent & {
  error: string;
};

export type TaskSchedulerLifecycleEvent = {
  timestamp: string;
  status: TaskSchedulerStatus;
};

export type TaskSchedulerHooks = {
  onTaskStarted?: (event: TaskSchedulerRunEvent) => void | Promise<void>;
  onTaskCompleted?: (event: TaskSchedulerRunEvent) => void | Promise<void>;
  onTaskFailed?: (event: TaskSchedulerFailureEvent) => void | Promise<void>;
  onSchedulerStarted?: (event: TaskSchedulerLifecycleEvent) => void | Promise<void>;
  onSchedulerStopped?: (event: TaskSchedulerLifecycleEvent) => void | Promise<void>;
};

export type PersistentTaskSchedulerOptions = {
  store: ScheduledTaskStore;
  lock: SchedulerLock;
  runner: ScheduledTaskRunner;
  scope?: TaskSchedulerScope;
  hooks?: TaskSchedulerHooks;
  lockHeartbeatMs?: number;
};

// Node runs a timer whose delay is over this at once, so a longer wait is held in steps.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function applyTaskUpdate(existing: ScheduledTask, input: ScheduledTaskUpdate) {
  const {
    name: inputName,
    description: inputDescription,
    workspaceDir: inputWorkspaceDir,
    ...inputRest
  } = input;
  const nextTask: ScheduledTask = {
    ...existing,
    ...inputRest,
    updatedAt: new Date().toISOString(),
  };
  if (
    input.intervalSeconds === undefined &&
    (input.type !== undefined || input.schedule !== undefined)
  ) {
    Object.assign(nextTask, resolveScheduledTaskDefinition(nextTask));
  }
  if (Object.hasOwn(input, 'description') && input.description === undefined) {
    delete nextTask.description;
  } else if (inputDescription !== undefined) {
    nextTask.description = inputDescription;
  }
  if (Object.hasOwn(input, 'name') && input.name === undefined) {
    delete nextTask.name;
  } else if (inputName !== undefined) {
    nextTask.name = inputName;
  }
  if (Object.hasOwn(input, 'workspaceDir') && input.workspaceDir === undefined) {
    delete nextTask.workspaceDir;
  } else if (inputWorkspaceDir !== undefined) {
    nextTask.workspaceDir = inputWorkspaceDir;
  }
  if (input.enabled !== undefined && input.enabled !== existing.enabled) {
    nextTask.runHistory = appendTaskHistory(
      existing.runHistory,
      input.enabled
        ? createTaskHistoryEntry('resumed', 'Task resumed')
        : createTaskHistoryEntry('paused', 'Task paused'),
    );
  }
  const task = withNextRun(nextTask);
  if (input.enabled !== false && existing.lastStatus === 'error' && existing.lastError) {
    delete task.lastError;
  }
  return task;
}

function scheduleKey(task: ScheduledTask) {
  return JSON.stringify([
    task.type,
    task.schedule,
    task.type === 'interval' ? task.intervalSeconds : null,
    task.type === 'interval' ? task.nextRunAt : null,
  ]);
}

const UNKNOWN_RESULT = 'Run result could not be saved. Check the outcome before retrying.';

interface ActiveRun {
  task?: ScheduledTask;
  expired?: ScheduledTask;
}

interface ActiveSchedule {
  key: string;
  pendingKey?: string;
  timer?: { handle: NodeJS.Timeout; at: number };
  cron?: Cron;
}

export class PersistentTaskScheduler implements TaskScheduler {
  readonly acceptsPartialSchedule = true;
  private readonly schedules = new Map<string, ActiveSchedule>();
  private readonly runs = new Map<string, ActiveRun>();
  private readonly recoveries = new Map<string, { timer?: NodeJS.Timeout }>();
  private revision = 0;
  private generation = new AbortController();
  private active = false;
  private refreshRetry: NodeJS.Timeout | undefined;
  private unwatch: (() => void) | undefined;
  private lockHeartbeat: NodeJS.Timeout | undefined;
  private standbyTimer: NodeJS.Timeout | undefined;
  private readonly scope: TaskSchedulerScope;

  constructor(private readonly options: PersistentTaskSchedulerOptions) {
    this.scope = { ...options.scope };
  }

  async list(scope: TaskSchedulerScope = {}): Promise<ScheduledTask[]> {
    return await this.options.store.list(this.applyScope(scope));
  }

  async get(taskId: string, scope: TaskSchedulerScope = {}): Promise<ScheduledTask | undefined> {
    return await this.options.store.get(taskId, this.applyScope(scope));
  }

  async status(): Promise<TaskSchedulerStatus> {
    const tasks = await this.options.store.list(this.scope);
    let scheduledTimerCount = 0;
    let scheduledCronCount = 0;
    for (const schedule of this.schedules.values()) {
      if (schedule.timer) scheduledTimerCount++;
      if (schedule.cron) scheduledCronCount++;
    }
    const holderPid = await this.options.lock.holderPid();
    const lock: TaskSchedulerStatus['lock'] = {
      path: this.options.lock.path,
      acquired: this.options.lock.isAcquired(),
    };
    if (holderPid !== undefined) {
      lock.holderPid = holderPid;
    }
    return {
      active: this.active,
      pid: process.pid,
      taskCount: tasks.length,
      scheduledTimerCount,
      scheduledCronCount,
      runningTaskIds: [...this.runs.keys()],
      lock,
    };
  }

  hasPendingWork(): boolean {
    if (!this.active || this.runs.size || this.recoveries.size || this.refreshRetry) return true;
    for (const schedule of this.schedules.values()) {
      if (schedule.timer || schedule.cron) return true;
    }
    return false;
  }

  isActive(): boolean {
    return this.active;
  }

  async create(input: ScheduledTaskCreateInput, signal?: AbortSignal): Promise<ScheduledTask> {
    if (!matchesScheduledTaskScope(input, this.scope)) {
      throw new Error('Scheduled task is outside this scheduler scope.');
    }
    const now = new Date().toISOString();
    const task = withNextRun({
      id: randomUUID(),
      ...input,
      createdAt: now,
      updatedAt: now,
      runCount: 0,
      runHistory:
        input.enabled === false ? [createTaskHistoryEntry('paused', 'Created paused')] : [],
    });
    const created = await this.options.store.create(task, signal);
    if (this.active) {
      this.schedule(created);
    }
    return created;
  }

  private async modify(id: string, change: TaskChange, scope = this.scope, signal?: AbortSignal) {
    const { store } = this.options;
    if (store.modify) return store.modify(id, scope, change, signal);
    return serializeWrite(store, id, signal, async (beginWrite) => {
      const current = await store.get(id, scope);
      signal?.throwIfAborted();
      const updated = current && change(current);
      if (!updated) return;
      beginWrite();
      return store.update(id, updated, scope);
    });
  }

  async update(
    taskId: string,
    input: ScheduledTaskUpdate,
    scope: TaskSchedulerScope = {},
    signal?: AbortSignal,
  ): Promise<ScheduledTask | undefined> {
    const updated = await this.modify(
      taskId,
      (existing) => applyTaskUpdate(existing, input),
      this.applyScope(scope),
      signal,
    );
    if (this.active && updated) {
      this.schedule(updated);
    }
    return updated;
  }

  async delete(
    taskId: string,
    scope: TaskSchedulerScope = {},
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { store } = this.options;
    signal?.throwIfAborted();
    const remove = () => store.delete(taskId, this.applyScope(scope), signal);
    const deleted = await (store.modify
      ? remove()
      : serializeWrite(store, taskId, signal, (beginWrite) => {
          beginWrite();
          return remove();
        }));
    if (deleted) {
      this.cancelResultRecovery(taskId);
      this.unschedule(taskId);
    }
    return deleted;
  }

  async runNow(
    taskId: string,
    scope: TaskSchedulerScope = {},
    signal?: AbortSignal,
  ): Promise<ScheduledTask | undefined> {
    const task = await this.options.store.get(taskId, this.applyScope(scope));
    if (!task) {
      return undefined;
    }
    signal?.throwIfAborted();
    void this.execute(taskId, undefined, signal);
    return task;
  }

  async start(): Promise<void> {
    if (this.active) {
      return;
    }
    this.clearStandby();
    if (!(await this.options.lock.acquire())) {
      this.scheduleStandby();
      return;
    }
    try {
      this.active = true;
      this.startLockHeartbeat();
      const resumeWatch = this.watchStore();
      const tasks = await this.options.store.list(this.scope);
      for (const task of tasks) {
        if (
          task.lastStatus !== 'running' &&
          (!task.enabled ||
            (task.type !== 'interval' && task.nextRunAt && Date.parse(task.nextRunAt) > Date.now()))
        ) {
          this.schedule(task);
          continue;
        }
        const refreshed = await this.modify(task.id, (current) => {
          if (current.lastStatus !== 'running') {
            const next = withNextRun(current);
            return next.nextRunAt !== current.nextRunAt ? next : undefined;
          }
          const message = 'Process was interrupted while task was running';
          return withNextRun({
            ...current,
            lastStatus: 'error' as const,
            lastError: message,
            runHistory: updateTaskHistoryEntry(
              current.runHistory,
              findLastRunningEntryId(current.runHistory),
              {
                status: 'error',
                message,
              },
            ),
            updatedAt: new Date().toISOString(),
          });
        });
        const latest = refreshed ?? (await this.options.store.get(task.id, this.scope));
        if (latest) this.schedule(latest);
      }
      resumeWatch?.();
      await this.emitSchedulerStarted();
    } catch (error) {
      try {
        await this.stop();
      } catch (cleanupError) {
        logSchedulerError('Clean up scheduler startup', cleanupError);
      }
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.clearStandby();
    this.unwatch?.();
    this.unwatch = undefined;
    clearTimeout(this.refreshRetry);
    this.refreshRetry = undefined;
    for (const id of this.schedules.keys()) this.unschedule(id);
    for (const id of this.recoveries.keys()) this.cancelResultRecovery(id);
    this.active = false;
    this.generation.abort();
    this.generation = new AbortController();
    if (this.lockHeartbeat) {
      clearInterval(this.lockHeartbeat);
      this.lockHeartbeat = undefined;
    }
    await this.options.lock.release();
    await this.emitSchedulerStopped();
  }

  private watchStore() {
    const store = this.options.store;
    if (!store.watch) return;
    // Subscribe before listing to catch concurrent edits, but don't dispatch during recovery.
    const { signal } = this.generation;
    let running = true;
    let pending = false;
    let delay = 1000;
    const reconcile = async () => {
      if (signal.aborted) return;
      clearTimeout(this.refreshRetry);
      pending = true;
      if (running) return;
      running = true;
      do {
        pending = false;
        const revision = this.revision;
        try {
          const read = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
          const tasks = await store.list(this.scope, read);
          read.throwIfAborted();
          delay = 1000;
          if (revision !== this.revision || pending) {
            pending = true;
            continue;
          }
          this.refreshRetry = undefined;
          const removed = new Set([...this.schedules.keys(), ...this.recoveries.keys()]);
          for (const task of tasks) {
            removed.delete(task.id);
            if (!task.enabled) {
              if (this.schedules.has(task.id)) this.unschedule(task.id);
              continue;
            }
            const key = scheduleKey(task);
            const current = this.schedules.get(task.id);
            if (current?.key !== key && current?.pendingKey !== key) this.schedule(task);
          }
          for (const id of removed) {
            this.unschedule(id);
            this.cancelResultRecovery(id);
          }
        } catch (error) {
          if (signal.aborted) return;
          logSchedulerError('Refresh scheduled tasks', error);
          if (!pending) {
            this.refreshRetry = setTimeout(reconcile, delay);
            this.refreshRetry.unref();
            delay = Math.min(delay * 2, 60000);
          }
        }
      } while (pending);
      running = false;
    };
    this.unwatch = store.watch(reconcile);
    return () => {
      running = false;
      if (pending) void reconcile();
    };
  }

  private schedule(task: ScheduledTask): void {
    this.unschedule(task.id);
    if (!this.active || !task.enabled) {
      return;
    }
    const schedule: ActiveSchedule = { key: scheduleKey(task) };
    this.schedules.set(task.id, schedule);
    if (task.type === 'cron') {
      try {
        schedule.cron = new Cron(
          scheduleExpressionForCroner(task.schedule),
          { unref: true },
          () => {
            void this.execute(task.id, task);
          },
        );
      } catch (error) {
        void this.markScheduleError(
          task,
          error instanceof Error ? error.message : String(error),
        ).catch((error) => logSchedulerError('Save schedule error', error));
      }
      return;
    }
    if (task.type === 'once') {
      const target = new Date(task.schedule);
      const delayMs = target.getTime() - Date.now();
      if (!Number.isFinite(delayMs) || delayMs <= 0) {
        const run = this.runs.get(task.id);
        if (run) {
          run.expired = task;
          return;
        }
        void this.markScheduleError(task, `Scheduled time ${task.schedule} is in the past`).catch(
          (error) => logSchedulerError('Save schedule error', error),
        );
        return;
      }
      this.setTimerAt(schedule, target.getTime(), () => {
        void this.execute(task.id, task);
      });
      return;
    }
    const intervalMs = task.intervalSeconds * 1000;
    // Use the persisted deadline even when a file notification was delayed.
    const at = task.nextRunAt ? Date.parse(task.nextRunAt) : Date.now() + intervalMs;
    const runAt = (due: number): void => {
      this.setTimerAt(schedule, due, () => {
        runAt(Date.now() + intervalMs);
        void this.execute(task.id, task);
      });
    };
    runAt(at);
  }

  private setTimerAt(schedule: ActiveSchedule, at: number, onDue: () => void): void {
    const delayMs = at - Date.now();
    const timer = setTimeout(
      () => {
        if (schedule.timer?.handle !== timer) return;
        delete schedule.timer;
        if (delayMs > MAX_TIMER_DELAY_MS || Date.now() < at) {
          this.setTimerAt(schedule, at, onDue);
        } else {
          onDue();
        }
      },
      Math.min(delayMs, MAX_TIMER_DELAY_MS),
    );
    timer.unref();
    schedule.timer = { handle: timer, at };
  }

  private async execute(
    taskId: string,
    scheduled?: ScheduledTask,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.active) return;
    const active = this.runs.get(taskId);
    if (active) {
      // Keep the schedule visible to the watcher until the active run settles.
      if (scheduled?.type === 'once') active.expired = scheduled;
      return;
    }
    const run: ActiveRun = {};
    this.runs.set(taskId, run);
    try {
      await this.runTask(taskId, run, scheduled, signal);
    } catch {
      console.error('[pi-task-scheduler] Task state could not be read or persisted.');
    } finally {
      this.runs.delete(taskId);
      const { expired, task } = run;
      if (
        expired &&
        this.active &&
        this.schedules.get(taskId)?.key === scheduleKey(expired) &&
        (!task || scheduleKey(task) !== scheduleKey(expired))
      )
        this.schedule(expired);
    }
  }

  private async runTask(
    taskId: string,
    active: ActiveRun,
    scheduled?: ScheduledTask,
    signal?: AbortSignal,
  ) {
    const generation = this.generation;
    const startedAt = new Date().toISOString();
    const runningEntry = createTaskHistoryEntry('running', 'Run started', {
      createdAt: startedAt,
      sessionId: createScheduledTaskRunSessionId(),
    });
    const task = await this.modify(
      taskId,
      (current) => {
        if (!this.active || this.generation !== generation || !current.enabled) return;
        if (
          scheduled &&
          (scheduled.type !== current.type ||
            scheduled.schedule !== current.schedule ||
            (current.type === 'interval' &&
              scheduled.intervalSeconds !== current.intervalSeconds) ||
            (this.options.store.watch &&
              current.type === 'interval' &&
              current.nextRunAt &&
              Date.parse(current.nextRunAt) > Date.now()))
        )
          return;
        const history =
          current.lastStatus === 'running' && this.recoveries.has(taskId)
            ? updateTaskHistoryEntry(
                current.runHistory,
                findLastRunningEntryId(current.runHistory),
                {
                  status: 'error',
                  message: UNKNOWN_RESULT,
                },
              )
            : current.runHistory;
        return {
          ...current,
          lastStatus: 'running',
          runHistory: appendTaskHistory(history, runningEntry),
          updatedAt: startedAt,
        };
      },
      this.scope,
      signal,
    );
    if (!task || !this.active || this.generation !== generation) return;
    this.cancelResultRecovery(taskId);
    active.task = task;
    const run: ScheduledTaskRunContext = {
      historyEntryId: runningEntry.id,
      sessionId: runningEntry.sessionId ?? task.sessionId,
      startedAt,
    };
    await this.emitHook(() =>
      this.options.hooks?.onTaskStarted?.({ task, run, timestamp: startedAt }),
    );
    try {
      if (!this.active || this.generation !== generation) return;
      signal?.throwIfAborted();
      await this.options.runner(task, run);
      await this.finishRun(task, run);
    } catch (error) {
      const failure = describeToolError(
        'Scheduled task execution',
        error,
        'The run may have performed actions. Inspect its state before triggering another run.',
      );
      console.error(
        `[pi-task-scheduler] task execution failed (category=${failure.errorCategory})`,
      );
      try {
        await this.finishRun(task, run, failure.error);
      } catch (writeError) {
        if (!this.active || generation !== this.generation) throw writeError;
        await this.recoverRunResult(task, run);
      }
    }
  }

  private cancelResultRecovery(taskId: string): void {
    clearTimeout(this.recoveries.get(taskId)?.timer);
    this.recoveries.delete(taskId);
  }

  private recoverRunResult(task: ScheduledTask, run: ScheduledTaskRunContext) {
    // Track the first write too. A deletion during that write must prevent a later retry.
    const recovery: { timer?: NodeJS.Timeout } = {};
    this.recoveries.set(task.id, recovery);
    let delay = 1000;
    const retry = async () => {
      if (this.recoveries.get(task.id) !== recovery) return;
      try {
        await this.finishRun(task, run, UNKNOWN_RESULT, true);
        if (this.recoveries.get(task.id) === recovery) this.recoveries.delete(task.id);
      } catch (error) {
        if (this.recoveries.get(task.id) !== recovery) return;
        logSchedulerError('Recover run result', error);
        recovery.timer = setTimeout(retry, delay);
        recovery.timer.unref();
        delay = Math.min(60000, delay * 2);
      }
    };
    return retry();
  }

  private async finishRun(
    task: ScheduledTask,
    run: ScheduledTaskRunContext,
    error?: string,
    recovering = false,
  ) {
    const generation = this.generation;
    const timestamp = new Date().toISOString();
    const stored = await this.saveRunState(task, (latest) => {
      if (
        (recovering && (!this.active || generation !== this.generation)) ||
        latest.lastStatus !== 'running' ||
        findLastRunningEntryId(latest.runHistory) !== run.historyEntryId
      )
        return;
      const status = error === undefined ? 'success' : 'error';
      const updated: ScheduledTask = {
        ...latest,
        lastStatus: status,
        updatedAt: timestamp,
        runHistory: updateTaskHistoryEntry(latest.runHistory, run.historyEntryId, {
          status,
          message: error ?? 'Run completed',
        }),
      };
      if (error === undefined) {
        updated.lastRunAt = timestamp;
        updated.runCount++;
        delete updated.lastError;
      } else updated.lastError = error;

      if (
        scheduleKey(latest) !== scheduleKey(task) ||
        (task.type === 'interval' && updated.enabled)
      )
        return updated;
      if (
        task.type === 'once' &&
        (error === undefined || (recovering && Date.parse(task.schedule) <= Date.now()))
      )
        updated.enabled = false;
      return withNextRun(updated);
    });
    if (!stored) return;
    if (!stored.enabled && generation === this.generation) this.unschedule(task.id);
    const event = { task: stored, run, timestamp };
    await this.emitHook(() =>
      error === undefined
        ? this.options.hooks?.onTaskCompleted?.(event)
        : this.options.hooks?.onTaskFailed?.({ ...event, error }),
    );
  }

  private async saveRunState(task: ScheduledTask, change: TaskChange) {
    const { id } = task;
    const schedule = this.schedules.get(id);
    if (!schedule?.timer || task.type !== 'interval' || schedule.key !== scheduleKey(task))
      return this.modify(id, change);

    // Only this schedule owns its deadline. A replacement makes the old write obsolete.
    const current = () => this.schedules.get(id) === schedule;
    const matches = (latest: ScheduledTask) => current() && scheduleKey(latest) === schedule.key;
    const persist = async (update: TaskChange, signal?: AbortSignal) => {
      let writtenAt: number | undefined;
      const apply = (latest: ScheduledTask) => {
        const next = update(latest);
        if (!next?.enabled || !schedule.timer || !matches(latest)) return next;
        writtenAt = schedule.timer.at;
        next.nextRunAt = new Date(writtenAt).toISOString();
        // A watcher may observe our replacement before the write returns.
        schedule.pendingKey = scheduleKey(next);
        return next;
      };
      try {
        const stored = await this.modify(id, apply, this.scope, signal);
        if (
          stored &&
          writtenAt !== undefined &&
          current() &&
          schedule.pendingKey === scheduleKey(stored)
        ) {
          schedule.key = schedule.pendingKey;
          this.revision++;
          return { stored, missedTick: !!schedule.timer && schedule.timer.at > writtenAt };
        }
        return { stored, missedTick: false };
      } finally {
        delete schedule.pendingKey;
      }
    };

    const { stored, missedTick } = await persist(change);
    if (missedTick && !this.options.store.modify) {
      // Only repair the deadline. Keep the next claim free to supersede a slow write.
      const { signal } = this.generation;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
      const refresh = (latest: ScheduledTask) => {
        if (latest.enabled && latest.lastStatus !== 'running' && matches(latest))
          return { ...latest };
      };
      const repair = async () => {
        while (current()) {
          if (!(await persist(refresh, deadline)).missedTick) break;
        }
      };
      void repair().catch((error) => {
        if (!signal.aborted) logSchedulerError('Refresh interval deadline', error);
      });
    }
    return stored;
  }

  private unschedule(taskId: string): void {
    this.revision++;
    const schedule = this.schedules.get(taskId);
    this.schedules.delete(taskId);
    if (schedule?.timer) {
      clearTimeout(schedule.timer.handle);
      delete schedule.timer;
    }
    schedule?.cron?.stop();
  }

  private async markScheduleError(expected: ScheduledTask, error: string): Promise<void> {
    const taskId = expected.id;
    const generation = this.generation;
    const stored = await this.modify(taskId, (task) => {
      if (
        generation !== this.generation ||
        !this.active ||
        !task.enabled ||
        scheduleKey(task) !== scheduleKey(expected)
      )
        return;
      const updated = {
        ...task,
        enabled: false,
        lastStatus: 'error' as const,
        lastError: error,
        runHistory: appendTaskHistory(task.runHistory, createTaskHistoryEntry('error', error)),
        updatedAt: new Date().toISOString(),
      };
      delete updated.nextRunAt;
      return updated;
    });
    if (!stored) return;
    await this.emitHook(() =>
      this.options.hooks?.onTaskFailed?.({
        task: stored,
        run: {
          historyEntryId: stored.runHistory?.at(-1)?.id ?? taskId,
          sessionId: stored.sessionId,
          startedAt: stored.updatedAt,
        },
        timestamp: stored.updatedAt,
        error,
      }),
    );
  }

  private startLockHeartbeat(): void {
    if (!this.options.lock.extend) {
      return;
    }
    this.lockHeartbeat = setInterval(() => {
      void this.renewLeadership();
    }, this.lockHeartbeatMs());
    this.lockHeartbeat.unref();
  }

  private async renewLeadership(): Promise<void> {
    try {
      if (await this.options.lock.extend?.()) {
        return;
      }
    } catch (error) {
      logSchedulerError('Renew scheduler lock', error);
    }
    // Leadership is unknown after a failed renewal; stop so two leaders never run tasks.
    try {
      await this.stop();
    } catch (error) {
      logSchedulerError('Stop scheduler after losing lock', error);
    }
    this.scheduleStandby();
  }

  private scheduleStandby(): void {
    if (this.standbyTimer) {
      return;
    }
    this.standbyTimer = setTimeout(() => {
      this.standbyTimer = undefined;
      this.start().catch((error) => {
        logSchedulerError('Retry scheduler lock', error);
        this.scheduleStandby();
      });
    }, this.lockHeartbeatMs());
    this.standbyTimer.unref();
  }

  private clearStandby(): void {
    if (this.standbyTimer) {
      clearTimeout(this.standbyTimer);
      this.standbyTimer = undefined;
    }
  }

  private lockHeartbeatMs(): number {
    return this.options.lockHeartbeatMs ?? 10_000;
  }

  private async emitSchedulerStarted(): Promise<void> {
    const status = await this.status();
    await this.emitHook(() =>
      this.options.hooks?.onSchedulerStarted?.({
        timestamp: new Date().toISOString(),
        status,
      }),
    );
  }

  private async emitSchedulerStopped(): Promise<void> {
    const status = await this.status();
    await this.emitHook(() =>
      this.options.hooks?.onSchedulerStopped?.({
        timestamp: new Date().toISOString(),
        status,
      }),
    );
  }

  private async emitHook(callback: () => void | Promise<void>): Promise<void> {
    try {
      await callback();
    } catch {
      // Hooks are observability side effects; scheduler state must not depend on them.
    }
  }

  private applyScope(scope: TaskSchedulerScope): TaskSchedulerScope {
    return { ...scope, ...this.scope };
  }
}

export function matchesScheduledTaskScope(
  task: Pick<ScheduledTask, 'tenantId' | 'userId' | 'sessionId'>,
  scope: TaskSchedulerScope,
): boolean {
  return (
    (scope.tenantId === undefined || task.tenantId === scope.tenantId) &&
    (scope.userId === undefined || task.userId === scope.userId) &&
    (scope.sessionId === undefined || task.sessionId === scope.sessionId)
  );
}

export class ScheduleValidationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function resolveScheduledTaskDefinition(input: {
  type?: ScheduledTaskType;
  schedule?: string;
}): Pick<ScheduledTask, 'type' | 'schedule' | 'intervalSeconds'> {
  const type = input.type;
  if (!isScheduledTaskType(type)) {
    throw new ScheduleValidationError(
      'invalid_schedule_type',
      'Choose cron, once, or interval as the schedule type.',
    );
  }
  if (!input.schedule?.trim()) {
    throw new ScheduleValidationError(
      'schedule_required',
      `${type} scheduled tasks require a schedule.`,
    );
  }
  if (type === 'interval') {
    const intervalSeconds = parseIntervalSeconds(input.schedule);
    if (!intervalSeconds) throw invalidIntervalSchedule();
    return {
      type,
      schedule: input.schedule.trim(),
      intervalSeconds,
    };
  }
  if (type === 'once') {
    const schedule = resolveOnceSchedule(input.schedule);
    const delaySeconds = Math.max(1, Math.ceil((new Date(schedule).getTime() - Date.now()) / 1000));
    return { type, schedule, intervalSeconds: delaySeconds };
  }
  validateCronSchedule(input.schedule);
  return {
    type,
    schedule: input.schedule.trim(),
    intervalSeconds: 0,
  };
}

export function normalizeScheduledTask(rawTask: ScheduledTask): ScheduledTask {
  const raw = rawTask as ScheduledTask & {
    type?: unknown;
    schedule?: unknown;
    intervalSeconds?: unknown;
    enabled?: unknown;
    workspaceDir?: unknown;
    runCount?: unknown;
    runHistory?: unknown;
    timeoutMs?: unknown;
  };
  const type = isScheduledTaskType(raw.type) ? raw.type : 'interval';
  const intervalSeconds =
    typeof raw.intervalSeconds === 'number' && Number.isFinite(raw.intervalSeconds)
      ? Math.max(5, Math.floor(raw.intervalSeconds))
      : 60;
  const schedule =
    typeof raw.schedule === 'string' && raw.schedule.trim()
      ? raw.schedule.trim()
      : type === 'interval'
        ? `${intervalSeconds}s`
        : '';
  const task: ScheduledTask = {
    ...rawTask,
    type,
    schedule,
    intervalSeconds,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    runCount:
      typeof raw.runCount === 'number' && Number.isFinite(raw.runCount)
        ? Math.max(0, Math.floor(raw.runCount))
        : 0,
    runHistory: Array.isArray(raw.runHistory)
      ? raw.runHistory.filter(isTaskHistoryEntry).slice(-25)
      : [],
  };
  if (typeof raw.workspaceDir === 'string' && raw.workspaceDir.trim()) {
    task.workspaceDir = raw.workspaceDir.trim();
  } else {
    delete task.workspaceDir;
  }
  if (typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0) {
    task.timeoutMs = Math.floor(raw.timeoutMs);
  } else {
    delete task.timeoutMs;
  }
  const nextRunAt = computeNextRunAt(task);
  if (nextRunAt) {
    task.nextRunAt = nextRunAt;
  } else if (!task.enabled || task.type === 'once') {
    delete task.nextRunAt;
  }
  return task;
}

export function computeNextRunAt(task: ScheduledTask): string | undefined {
  if (!task.enabled) {
    return undefined;
  }
  if (task.type === 'interval') {
    const nextRun = intervalRunDate(task.intervalSeconds);
    if (!nextRun) throw invalidIntervalSchedule();
    return nextRun.toISOString();
  }
  if (task.type === 'once') {
    const target = new Date(task.schedule);
    if (Number.isNaN(target.getTime()) || target.getTime() <= Date.now()) {
      return undefined;
    }
    return target.toISOString();
  }
  try {
    const cron = new Cron(scheduleExpressionForCroner(task.schedule), { paused: true });
    const next = cron.nextRun()?.toISOString();
    cron.stop();
    return next;
  } catch {
    return undefined;
  }
}

export function createTaskHistoryEntry(
  status: ScheduledTaskRunHistoryEntry['status'],
  message?: string,
  options: { createdAt?: string; sessionId?: string } = {},
): ScheduledTaskRunHistoryEntry {
  return {
    id: randomUUID(),
    status,
    createdAt: options.createdAt ?? new Date().toISOString(),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(message ? { message } : {}),
  };
}

export function appendTaskHistory(
  history: ScheduledTaskRunHistoryEntry[] | undefined,
  entry: ScheduledTaskRunHistoryEntry,
): ScheduledTaskRunHistoryEntry[] {
  const entries = [...(history ?? []), entry];
  // The running entry also identifies which completion may update this task.
  const recent = entries.slice(-25);
  if (entries.length > 25 && (entry.status === 'paused' || entry.status === 'resumed')) {
    const active = entries.findLast((item) => item.status === 'running');
    if (active && !recent.includes(active)) return [active, ...entries.slice(-24)];
  }
  return recent;
}

export function updateTaskHistoryEntry(
  history: ScheduledTaskRunHistoryEntry[] | undefined,
  entryId: string,
  patch: Pick<ScheduledTaskRunHistoryEntry, 'status'> &
    Pick<Partial<ScheduledTaskRunHistoryEntry>, 'message'>,
): ScheduledTaskRunHistoryEntry[] {
  return (history ?? [])
    .map((entry) => (entry.id === entryId ? { ...entry, ...patch } : entry))
    .slice(-25);
}

function findLastRunningEntryId(history: ScheduledTaskRunHistoryEntry[] | undefined): string {
  return history?.findLast((entry) => entry.status === 'running')?.id ?? '';
}

export function createScheduledTaskRunSessionId(): string {
  return `scheduled-run-${randomUUID()}`;
}

export function scheduleExpressionForCroner(value: string): string {
  const schedule = value.trim();
  return schedule.toUpperCase().startsWith('RRULE:') ? rruleToCronSchedule(schedule) : schedule;
}

function logSchedulerError(action: string, error: unknown): void {
  const failure = describeToolError(action, error);
  console.error(`[pi-task-scheduler] ${failure.errorCategory}: ${failure.error}`);
}

function withNextRun<T extends ScheduledTask>(task: T): T {
  const nextRunAt = computeNextRunAt(task);
  const result: T = { ...task };
  if (nextRunAt) {
    result.nextRunAt = nextRunAt;
  } else {
    delete result.nextRunAt;
  }
  return result;
}

function isScheduledTaskType(value: unknown): value is ScheduledTaskType {
  return value === 'cron' || value === 'once' || value === 'interval';
}

function isTaskHistoryEntry(value: unknown): value is ScheduledTaskRunHistoryEntry {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const entry = value as Partial<ScheduledTaskRunHistoryEntry>;
  return (
    typeof entry.id === 'string' &&
    typeof entry.createdAt === 'string' &&
    (entry.status === 'success' ||
      entry.status === 'error' ||
      entry.status === 'running' ||
      entry.status === 'paused' ||
      entry.status === 'resumed') &&
    (entry.sessionId === undefined || typeof entry.sessionId === 'string') &&
    (entry.message === undefined || typeof entry.message === 'string')
  );
}

function sanitizeIntervalSeconds(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('intervalSeconds must be a positive number');
  }
  return Math.max(5, Math.floor(value));
}

function invalidIntervalSchedule(): ScheduleValidationError {
  return new ScheduleValidationError(
    'invalid_interval_schedule',
    'Use an interval such as "30s", "5m", or "1h".',
  );
}

function intervalRunDate(seconds: number): Date | undefined {
  const date = new Date(Date.now() + seconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function parseIntervalSeconds(value: string): number | undefined {
  const match = value.trim().match(/^(\d+)(s|m|h|d)$/);
  if (!match) {
    return undefined;
  }
  const rawAmount = match[1];
  const unit = match[2];
  if (!rawAmount || !unit) {
    return undefined;
  }
  const amount = Number(rawAmount);
  const multipliers: Record<string, number> = {
    s: 1,
    m: 60,
    h: 60 * 60,
    d: 24 * 60 * 60,
  };
  const multiplier = multipliers[unit];
  if (!Number.isFinite(amount) || !multiplier) {
    return undefined;
  }
  const seconds = amount * multiplier;
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || !intervalRunDate(seconds)) {
    return undefined;
  }
  return sanitizeIntervalSeconds(seconds);
}

function resolveOnceSchedule(value: string): string {
  const relative = parseRelativeSchedule(value);
  if (relative) {
    return relative;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ScheduleValidationError(
      'invalid_once_schedule',
      'Use an ISO timestamp or a relative delay such as "+10m".',
    );
  }
  if (date.getTime() <= Date.now()) {
    throw new ScheduleValidationError(
      'schedule_in_past',
      'A one-time schedule must be in the future.',
    );
  }
  return date.toISOString();
}

function parseRelativeSchedule(value: string): string | undefined {
  const match = value.trim().match(/^\+(\d+)(s|m|h|d)$/);
  if (!match) {
    return undefined;
  }
  const rawAmount = match[1];
  const unit = match[2];
  if (!rawAmount || !unit) {
    return undefined;
  }
  const amount = Number(rawAmount);
  const multipliers: Record<string, number> = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  const multiplier = multipliers[unit];
  if (!Number.isFinite(amount) || !multiplier || amount <= 0) {
    return undefined;
  }
  const date = new Date(Date.now() + amount * multiplier);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function validateCronSchedule(value: string): void {
  const schedule = scheduleExpressionForCroner(value);
  const fields = schedule.split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) {
    throw new ScheduleValidationError(
      'invalid_cron_schedule',
      `Cron schedule must have 5 or 6 fields, got ${fields.length}.`,
    );
  }
  try {
    new Cron(schedule, { paused: true }).stop();
  } catch {
    throw new ScheduleValidationError(
      'invalid_cron_schedule',
      'Use a valid cron expression such as "0 9 * * 1-5".',
    );
  }
}

function rruleToCronSchedule(value: string): string {
  const body = value.trim().replace(/^RRULE:/i, '');
  const parts = Object.fromEntries(
    body.split(';').map((part) => {
      const [rawKey, rawValue = ''] = part.split('=');
      return [rawKey?.trim().toUpperCase() ?? '', rawValue.trim().toUpperCase()];
    }),
  );
  const freq = parts.FREQ;
  const hour = parseRruleNumber(parts.BYHOUR, 9, 0, 23);
  const minute = parseRruleNumber(parts.BYMINUTE, 0, 0, 59);
  if (freq === 'HOURLY') {
    return `${minute} * * * *`;
  }
  if (freq === 'DAILY') {
    return `${minute} ${hour} * * *`;
  }
  if (freq === 'WEEKLY') {
    const day = rruleDayToCron(parts.BYDAY);
    return `${minute} ${hour} * * ${day}`;
  }
  throw new ScheduleValidationError(
    'unsupported_schedule_frequency',
    'Use an hourly, daily, or weekly recurrence.',
  );
}

function parseRruleNumber(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number(value ?? fallback);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function rruleDayToCron(value: string | undefined): string {
  const days: Record<string, string> = {
    SU: '0',
    MO: '1',
    TU: '2',
    WE: '3',
    TH: '4',
    FR: '5',
    SA: '6',
  };
  if (!value) {
    return '*';
  }
  return value
    .split(',')
    .map((day) => days[day] ?? day)
    .join(',');
}
