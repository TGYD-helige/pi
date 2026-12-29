import {
  mkdirSync,
  readFileSync,
  unlinkSync,
  unwatchFile,
  watchFile,
  writeFileSync,
} from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { readJsonFile, writeJsonFile } from './json-file.js';
import {
  matchesScheduledTaskScope,
  normalizeScheduledTask,
  type ScheduledTask,
  type ScheduledTaskStore,
  type SchedulerLock,
  type TaskSchedulerScope,
} from './scheduler.js';

export class JsonScheduledTaskStore implements ScheduledTaskStore {
  private writeTail: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async list(scope: TaskSchedulerScope = {}): Promise<ScheduledTask[]> {
    const tasks = await this.load();
    return Array.from(tasks.values()).filter((task) => matchesScheduledTaskScope(task, scope));
  }

  async get(taskId: string, scope: TaskSchedulerScope = {}): Promise<ScheduledTask | undefined> {
    const tasks = await this.load();
    const task = tasks.get(taskId);
    return task && matchesScheduledTaskScope(task, scope) ? task : undefined;
  }

  async create(task: ScheduledTask): Promise<ScheduledTask> {
    const normalized = normalizeScheduledTask(task);
    await this.updateState((tasks) => {
      tasks.set(normalized.id, normalized);
      return true;
    });
    return normalized;
  }

  async update(
    taskId: string,
    task: ScheduledTask,
    scope: TaskSchedulerScope = {},
  ): Promise<ScheduledTask | undefined> {
    const normalized = normalizeScheduledTask(task);
    const updated = await this.updateState((tasks) => {
      const existing = tasks.get(taskId);
      if (!existing || !matchesScheduledTaskScope(existing, scope)) {
        return false;
      }
      tasks.set(taskId, normalized);
      return true;
    });
    if (!updated) {
      return undefined;
    }
    return normalized;
  }

  async delete(taskId: string, scope: TaskSchedulerScope = {}): Promise<boolean> {
    return await this.updateState((tasks) => {
      const existing = tasks.get(taskId);
      if (!existing || !matchesScheduledTaskScope(existing, scope)) {
        return false;
      }
      return tasks.delete(taskId);
    });
  }

  watch(listener: () => void): () => void {
    watchFile(this.filePath, { persistent: false, interval: 250 }, listener);
    return () => unwatchFile(this.filePath, listener);
  }

  private async load() {
    const rows = await readJsonFile<ScheduledTask[]>(this.filePath, []);
    if (!Array.isArray(rows)) throw new Error('Expected a scheduled task array');
    return new Map(
      rows.map((row) => {
        const task = normalizeScheduledTask(row);
        if (task.enabled && row.nextRunAt && Number.isFinite(Date.parse(row.nextRunAt))) {
          task.nextRunAt = row.nextRunAt;
        }
        return [task.id, task] as const;
      }),
    );
  }

  private updateState(mutator: (tasks: Map<string, ScheduledTask>) => boolean): Promise<boolean> {
    const pending = this.writeTail.then(async () => {
      await mkdir(path.dirname(this.filePath), { recursive: true });
      // Standby processes can edit tasks without owning the execution lock.
      const release = await lockfile.lock(this.filePath, {
        realpath: false,
        retries: { retries: 60, minTimeout: 10, maxTimeout: 200, randomize: true },
      });
      try {
        const tasks = await this.load();
        const result = mutator(tasks);
        if (result) await writeJsonFile(this.filePath, Array.from(tasks.values()));
        return result;
      } finally {
        await release();
      }
    });
    this.writeTail = pending.catch(() => undefined);
    return pending;
  }
}

export class FileSchedulerLock implements SchedulerLock {
  private acquired = false;

  constructor(readonly path: string) {}

  acquire(): boolean {
    mkdirSync(path.dirname(this.path), { recursive: true });
    // Serialize stale PID removal and creation. Status reads never remove a live claim.
    let release: () => void;
    try {
      release = lockfile.lockSync(this.path, { realpath: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOCKED') return false;
      throw error;
    }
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
      release();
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
      if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) {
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
