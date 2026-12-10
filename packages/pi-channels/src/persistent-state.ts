import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const PERSISTENT_STATE_VERSION = 1;
export const MAX_PERSISTED_DELIVERIES = 2_000;
const LOCK_STALE_RETRY_LIMIT = 3;
const STATE_LOCK_WAIT_MS = 25;
const STATE_LOCK_TIMEOUT_MS = 5_000;

export type DeliveryStatus = 'accepted' | 'running' | 'replied' | 'failed' | 'interrupted';

export interface PersistentSessionBinding {
  chatId: string;
  sessionId: string;
  sessionFile: string;
  updatedAt: string;
}

export interface PersistentDeliveryRecord {
  key: string;
  messageId?: string;
  eventId?: string;
  chatId: string;
  sender: string;
  sessionId: string;
  sessionFile: string;
  status: DeliveryStatus;
  receivedAt: string;
  updatedAt: string;
  repliedAt?: string;
  error?: string;
}

export interface PersistentBridgeState {
  version: number;
  bindings: Record<string, PersistentSessionBinding>;
  deliveries: Record<string, PersistentDeliveryRecord>;
  seenEventIds: Record<string, string>;
  [extra: string]: unknown;
}

export interface BridgeLockMetadata {
  pid: number;
  startedAt: string;
  cwd: string;
  adapterName: string;
}

export interface BridgeLockHandle {
  readonly path: string;
  readonly metadata: BridgeLockMetadata;
  release(): Promise<void>;
}

export interface BridgeLockInspection {
  running: boolean;
  stale: boolean;
  metadata?: BridgeLockMetadata;
}

export function defaultPersistentStateDir(cwd: string, configured?: string): string {
  const trimmed = configured?.trim();
  if (trimmed) return resolve(cwd, trimmed);
  return join(resolve(cwd), '.pi', 'channel-bridge');
}

export function persistentStateFilePath(stateDir: string): string {
  return join(resolve(stateDir), 'state.json');
}

export function persistentLockFilePath(stateDir: string, adapterName = 'feishu'): string {
  const safeName = adapterName.replace(/[^a-zA-Z0-9._-]/g, '_') || 'feishu';
  return join(resolve(stateDir), `${safeName}-bridge.lock`);
}

function emptyState(): PersistentBridgeState {
  return {
    version: PERSISTENT_STATE_VERSION,
    bindings: {},
    deliveries: {},
    seenEventIds: {},
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseState(raw: string, path: string): PersistentBridgeState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Persistent bridge state file "${path}" is malformed JSON; refusing to overwrite it.`,
    );
  }
  if (!isObjectRecord(parsed)) {
    throw new Error(
      `Persistent bridge state file "${path}" must contain a JSON object; refusing to overwrite it.`,
    );
  }
  const bindings = isObjectRecord(parsed.bindings)
    ? (parsed.bindings as Record<string, PersistentSessionBinding>)
    : {};
  const deliveries = isObjectRecord(parsed.deliveries)
    ? (parsed.deliveries as Record<string, PersistentDeliveryRecord>)
    : {};
  const seenEventIds = isObjectRecord(parsed.seenEventIds)
    ? (parsed.seenEventIds as Record<string, string>)
    : {};
  return {
    ...parsed,
    version: typeof parsed.version === 'number' ? parsed.version : PERSISTENT_STATE_VERSION,
    bindings,
    deliveries,
    seenEventIds,
  };
}

async function readStateFile(path: string): Promise<PersistentBridgeState> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return emptyState();
    }
    throw new Error(
      `Persistent bridge state file "${path}" could not be read; refusing to overwrite it.`,
    );
  }
  return parseState(raw, path);
}

async function writeAtomicJson(path: string, value: unknown): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const existingMode = await stat(path)
    .then((info) => info.mode & 0o777)
    .catch(() => undefined);
  const targetMode = existingMode !== undefined ? existingMode & 0o600 : 0o600;
  const mode = targetMode === 0 ? 0o600 : targetMode;

  const tempPath = join(dir, `.state-${process.pid}-${randomUUID()}.tmp`);
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    await handle.writeFile(payload, 'utf-8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await chmod(tempPath, mode).catch(() => undefined);
    await rename(tempPath, path);
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

async function readLockMetadata(lockPath: string): Promise<BridgeLockMetadata | undefined> {
  try {
    const raw = await readFile(lockPath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!isObjectRecord(parsed)) return undefined;
    if (
      typeof parsed.pid !== 'number' ||
      typeof parsed.startedAt !== 'string' ||
      typeof parsed.cwd !== 'string' ||
      typeof parsed.adapterName !== 'string'
    ) {
      return undefined;
    }
    return {
      pid: parsed.pid,
      startedAt: parsed.startedAt,
      cwd: parsed.cwd,
      adapterName: parsed.adapterName,
    };
  } catch {
    return undefined;
  }
}

export async function inspectBridgeLock(
  stateDir: string,
  adapterName = 'feishu',
  checkAlive: (pid: number) => boolean = isProcessAlive,
): Promise<BridgeLockInspection> {
  const lockPath = persistentLockFilePath(stateDir, adapterName);
  try {
    await stat(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { running: false, stale: false };
    }
    return { running: false, stale: false };
  }
  const metadata = await readLockMetadata(lockPath);
  if (!metadata) {
    return { running: false, stale: true };
  }
  const alive = checkAlive(metadata.pid);
  return {
    running: alive,
    stale: !alive,
    metadata,
  };
}

/**
 * Acquire an exclusive single-owner lock for a persistent bridge instance.
 * Stale locks from dead processes are cleaned up atomically.
 */
export async function acquireBridgeLock(options: {
  stateDir: string;
  cwd: string;
  adapterName?: string;
  pid?: number;
  checkAlive?: (pid: number) => boolean;
}): Promise<BridgeLockHandle> {
  const adapterName = options.adapterName ?? 'feishu';
  const pid = options.pid ?? process.pid;
  const checkAlive = options.checkAlive ?? isProcessAlive;
  const lockPath = persistentLockFilePath(options.stateDir, adapterName);
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });

  const metadata: BridgeLockMetadata = {
    pid,
    startedAt: new Date().toISOString(),
    cwd: resolve(options.cwd),
    adapterName,
  };

  for (let attempt = 0; attempt < LOCK_STALE_RETRY_LIMIT; attempt++) {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        lockPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600,
      );
      await handle.writeFile(`${JSON.stringify(metadata, null, 2)}\n`, 'utf-8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      let released = false;
      return {
        path: lockPath,
        metadata,
        async release() {
          if (released) return;
          released = true;
          const current = await readLockMetadata(lockPath);
          if (
            !current ||
            (current.pid === metadata.pid && current.startedAt === metadata.startedAt)
          ) {
            await rm(lockPath, { force: true }).catch(() => undefined);
          }
        },
      };
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw error;
      }
      const existing = await readLockMetadata(lockPath);
      if (existing && checkAlive(existing.pid)) {
        throw new Error(
          `Persistent bridge for "${adapterName}" is already running (pid ${existing.pid}).`,
        );
      }
      // Lock owner is gone or lock file is empty/corrupt; remove and retry atomic acquisition.
      await rm(lockPath, { force: true }).catch(() => undefined);
    }
  }

  throw new Error(`Could not acquire persistent bridge lock at "${lockPath}".`);
}

function pruneDeliveries(state: PersistentBridgeState): void {
  const entries = Object.values(state.deliveries);
  if (entries.length > MAX_PERSISTED_DELIVERIES) {
    const removable = entries
      .filter((entry) => entry.status !== 'accepted' && entry.status !== 'running')
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    const excess = entries.length - MAX_PERSISTED_DELIVERIES;
    for (const entry of removable.slice(0, excess)) {
      delete state.deliveries[entry.key];
    }
  }
  const eventKeys = Object.keys(state.seenEventIds);
  if (eventKeys.length > MAX_PERSISTED_DELIVERIES) {
    const sorted = eventKeys.sort((a, b) =>
      (state.seenEventIds[a] ?? '').localeCompare(state.seenEventIds[b] ?? ''),
    );
    const excess = eventKeys.length - MAX_PERSISTED_DELIVERIES;
    for (const key of sorted.slice(0, excess)) {
      delete state.seenEventIds[key];
    }
  }
}

async function acquireShortFileLock(lockPath: string): Promise<() => Promise<void>> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
  const owner = `${process.pid}:${randomUUID()}`;
  while (true) {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        lockPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600,
      );
      await handle.writeFile(owner, 'utf-8');
      await handle.close();
      handle = undefined;
      return async () => {
        await rm(lockPath, { force: true }).catch(() => undefined);
      };
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw error;
      }
      // Clean up a lock left behind by a crashed writer.
      const holderRaw = await readFile(lockPath, 'utf-8').catch(() => '');
      const holderPid = Number.parseInt(holderRaw.split(':')[0] ?? '', 10);
      if (Number.isInteger(holderPid) && holderPid > 0 && !isProcessAlive(holderPid)) {
        await rm(lockPath, { force: true }).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for persistent state lock at "${lockPath}".`);
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, STATE_LOCK_WAIT_MS));
    }
  }
}

/**
 * Atomic, cross-process coordinated JSON store for persistent bridge bindings and
 * message deduplication records.
 */
export class PersistentFeishuStateStore {
  readonly statePath: string;
  private readonly lockPath: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(stateDir: string) {
    this.statePath = persistentStateFilePath(stateDir);
    this.lockPath = `${this.statePath}.lock`;
  }

  async read(): Promise<PersistentBridgeState> {
    return readStateFile(this.statePath);
  }

  /**
   * Execute an atomic read-modify-write transaction serialized across both in-process
   * concurrent callers and sibling processes (such as CLI `/channel bridge bind`).
   */
  update<T>(mutator: (state: PersistentBridgeState) => T | Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const release = await acquireShortFileLock(this.lockPath);
      try {
        const state = await readStateFile(this.statePath);
        const result = await mutator(state);
        pruneDeliveries(state);
        await writeAtomicJson(this.statePath, state);
        return result;
      } finally {
        await release();
      }
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Mark any deliveries left in `'accepted'` or `'running'` by a previous bridge process
   * as `'interrupted'`. Keeping them in `deliveries` ensures redelivered Feishu events on
   * restart are still deduplicated rather than executed twice.
   */
  async markInterruptedOnStartup(): Promise<number> {
    return this.update((state) => {
      const now = new Date().toISOString();
      let count = 0;
      for (const record of Object.values(state.deliveries)) {
        if (record.status === 'accepted' || record.status === 'running') {
          record.status = 'interrupted';
          record.updatedAt = now;
          record.error = 'Bridge restarted before reply confirmation';
          count += 1;
        }
      }
      return count;
    });
  }

  async setBinding(
    binding: Omit<PersistentSessionBinding, 'updatedAt'>,
  ): Promise<PersistentSessionBinding> {
    return this.update((state) => {
      const saved: PersistentSessionBinding = {
        ...binding,
        updatedAt: new Date().toISOString(),
      };
      state.bindings[binding.chatId] = saved;
      return saved;
    });
  }

  async removeBinding(chatId: string): Promise<boolean> {
    return this.update((state) => {
      if (!(chatId in state.bindings)) return false;
      delete state.bindings[chatId];
      return true;
    });
  }
}
