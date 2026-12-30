import { mkdirSync, readFileSync, stat, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readJsonFile, writeJsonFile } from './json-file.js';
import {
  matchesScheduledTaskScope,
  normalizeScheduledTask,
  type ScheduledTask,
  type ScheduledTaskStore,
  type SchedulerLock,
  type TaskChange,
  type TaskSchedulerScope,
} from './scheduler.js';
import { serializeWrite } from './write-queue.js';

// Use SQLite only for OS-backed exclusion. A crash releases the transaction
// without needing a competing writer to decide when a lock is stale.
type Mutex = Pick<import('node:sqlite').DatabaseSync, 'exec' | 'close'>;
function tryLock(file: string): Mutex | undefined {
  const Database = process.versions.bun
    ? (
        process.getBuiltinModule('bun:sqlite') as
          | { Database: new (path: string) => Mutex }
          | undefined
      )?.Database
    : process.getBuiltinModule('node:sqlite')?.DatabaseSync;
  if (!Database) throw new Error('Scheduler file locking requires built-in SQLite.');
  const db = new Database(`${file}.mutex.sqlite`);
  try {
    db.exec('PRAGMA busy_timeout=0');
    db.exec('BEGIN IMMEDIATE');
    return db;
  } catch (error) {
    db.close();
    const failure = error as { code?: string; errcode?: number };
    if (failure.errcode === 5 || failure.code === 'SQLITE_BUSY') return;
    throw error;
  }
}

async function writeLock(file: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const db = tryLock(file);
    if (db) return db;
    await delay(20 + Math.random() * 30, undefined, { signal });
  }
}

export class JsonScheduledTaskStore implements ScheduledTaskStore {
  constructor(private readonly filePath: string) {}

  async list(scope: TaskSchedulerScope = {}, signal?: AbortSignal): Promise<ScheduledTask[]> {
    const tasks = await this.load(signal);
    return Array.from(tasks.values()).filter((task) => matchesScheduledTaskScope(task, scope));
  }

  async get(taskId: string, scope: TaskSchedulerScope = {}): Promise<ScheduledTask | undefined> {
    const tasks = await this.load();
    const task = tasks.get(taskId);
    return task && matchesScheduledTaskScope(task, scope) ? task : undefined;
  }

  async create(task: ScheduledTask, signal?: AbortSignal): Promise<ScheduledTask> {
    return this.updateState(signal, (tasks) => {
      const normalized = normalizeScheduledTask(task);
      tasks.set(normalized.id, normalized);
      return normalized;
    });
  }

  async update(taskId: string, task: ScheduledTask, scope: TaskSchedulerScope = {}) {
    return this.modify(taskId, scope, () => normalizeScheduledTask(task));
  }

  async modify(
    taskId: string,
    scope: TaskSchedulerScope,
    change: TaskChange,
    signal?: AbortSignal,
  ) {
    return this.updateState(signal, (tasks) => {
      const existing = tasks.get(taskId);
      if (!existing || !matchesScheduledTaskScope(existing, scope)) return;
      const updated = change(existing);
      if (updated) tasks.set(taskId, updated);
      return updated;
    });
  }

  async delete(
    taskId: string,
    scope: TaskSchedulerScope = {},
    signal?: AbortSignal,
  ): Promise<boolean> {
    return await this.updateState(signal, (tasks) => {
      const existing = tasks.get(taskId);
      if (!existing || !matchesScheduledTaskScope(existing, scope)) {
        return false;
      }
      return tasks.delete(taskId);
    });
  }

  watch(listener: () => void): () => void {
    let previous: string | undefined;
    let checking = false;
    let stopped = false;
    const timer = setInterval(() => {
      if (checking) return;
      checking = true;
      stat(this.filePath, (error, info) => {
        checking = false;
        if (stopped) return;
        // Compare identity as well as timestamps because writers replace the file.
        const current = error
          ? error.code
          : [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
        if (current === previous) return;
        previous = current;
        listener();
      });
    }, 250);
    timer.unref();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  private async load(signal?: AbortSignal) {
    const rows = await readJsonFile<ScheduledTask[]>(this.filePath, [], signal);
    if (!Array.isArray(rows)) throw new Error('Expected a scheduled task array');
    return new Map(
      rows.map((row) => {
        const task = normalizeScheduledTask(row);
        if (task.enabled && row.nextRunAt && Number.isFinite(Date.parse(row.nextRunAt))) {
          task.nextRunAt = row.nextRunAt;
        } else if (task.type === 'interval') {
          // Startup assigns legacy rows a single deadline instead of moving it on each read.
          delete task.nextRunAt;
        }
        return [task.id, task] as const;
      }),
    );
  }

  private updateState<T>(
    parent: AbortSignal | undefined,
    mutator: (tasks: Map<string, ScheduledTask>) => T,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(12000);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    return serializeWrite(this, this.filePath, signal, async (beginWrite) => {
      await mkdir(path.dirname(this.filePath), { recursive: true });
      // Standby processes can edit tasks without owning the execution lock.
      const lock = await writeLock(this.filePath, signal);
      try {
        const tasks = await this.load(signal);
        signal.throwIfAborted();
        const result = mutator(tasks);
        if (result) {
          beginWrite();
          await writeJsonFile(this.filePath, Array.from(tasks.values()), signal);
        }
        return result;
      } finally {
        lock.close();
      }
    });
  }
}

export class FileSchedulerLock implements SchedulerLock {
  private acquired = false;

  constructor(readonly path: string) {}

  acquire(): boolean {
    mkdirSync(path.dirname(this.path), { recursive: true });
    const lock = tryLock(this.path);
    if (!lock) return false;
    try {
      const holder = this.holderPid();
      if (holder) return holder === process.pid && this.acquired;
      try {
        unlinkSync(this.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      writeFileSync(this.path, String(process.pid), { flag: 'wx', mode: 0o600 });
      this.acquired = true;
      return true;
    } finally {
      lock.close();
    }
  }

  release(): void {
    if (!this.acquired) {
      return;
    }
    try {
      const pid = Number(readFileSync(this.path, 'utf8').trim());
      if (pid === process.pid) {
        unlinkSync(this.path);
      }
    } catch {
      // Lock was already gone; the scheduler is stopping anyway.
    }
    this.acquired = false;
  }

  isAcquired(): boolean {
    return this.acquired;
  }

  holderPid(): number | undefined {
    try {
      const pid = Number(readFileSync(this.path, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff && isProcessAlive(pid)) {
        return pid;
      }
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
