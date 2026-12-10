import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, link, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { resolveHome } from '@amaster.ai/pi-shared/settings';

export const PERSISTENT_STATE_VERSION = 1;
export const MAX_PERSISTED_DELIVERIES = 2_000;
const LOCK_STALE_RETRY_LIMIT = 4;
const STATE_LOCK_WAIT_MS = 25;
const STATE_LOCK_TIMEOUT_MS = 5_000;
const CORRUPT_LOCK_GRACE_MS = 2_000;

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
  nonce: string;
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

/**
 * Default persistent bridge runtime directory under Pi's user home (`resolveHome()`),
 * isolated per workspace so untrusted project trees cannot plant lock or state files.
 */
export function defaultPersistentStateDir(
  cwd: string,
  configured?: string,
  options?: { projectTrusted?: boolean },
): string {
  const trimmed = configured?.trim();
  if (trimmed) {
    // Only resolve relative configured paths against cwd when explicitly opted in or trusted;
    // project settings are already gated by projectTrusted, and global settings use absolute/home paths.
    if (options?.projectTrusted === false && !isAbsolute(trimmed)) {
      return join(resolveHome(), 'channel-bridge', workspaceHash(cwd));
    }
    return resolve(cwd, trimmed);
  }
  return join(resolveHome(), 'channel-bridge', workspaceHash(cwd));
}

function workspaceHash(cwd: string): string {
  return createHash('sha256').update(resolve(cwd)).digest('hex').slice(0, 16);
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

function parseObjectField<T>(
  record: Record<string, unknown>,
  field: string,
  path: string,
): Record<string, T> {
  const value = record[field];
  if (value === undefined) return {};
  if (!isObjectRecord(value)) {
    throw new Error(
      `Persistent bridge state file "${path}" has malformed "${field}" field; refusing to overwrite it.`,
    );
  }
  return value as Record<string, T>;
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
  if (parsed.version !== undefined && typeof parsed.version !== 'number') {
    throw new Error(
      `Persistent bridge state file "${path}" has malformed "version" field; refusing to overwrite it.`,
    );
  }
  const bindings = parseObjectField<PersistentSessionBinding>(parsed, 'bindings', path);
  const deliveries = parseObjectField<PersistentDeliveryRecord>(parsed, 'deliveries', path);
  const seenEventIds = parseObjectField<string>(parsed, 'seenEventIds', path);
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

type LockReadResult =
  | { status: 'missing' }
  | { status: 'unreadable' }
  | { status: 'corrupt'; linkedAtMs: number }
  | { status: 'valid'; metadata: BridgeLockMetadata };

async function readLockMetadata(lockPath: string): Promise<LockReadResult> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(lockPath, fsConstants.O_RDONLY);
    const info = await handle.stat();
    const raw = await handle.readFile('utf-8');
    // POSIX link(2) updates ctime even when the temp file keeps an older mtime.
    const linkedAtMs = Math.max(info.mtimeMs, info.ctimeMs);
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isObjectRecord(parsed)) return { status: 'corrupt', linkedAtMs };
      if (
        typeof parsed.pid !== 'number' ||
        typeof parsed.nonce !== 'string' ||
        typeof parsed.startedAt !== 'string' ||
        typeof parsed.cwd !== 'string' ||
        typeof parsed.adapterName !== 'string'
      ) {
        return { status: 'corrupt', linkedAtMs };
      }
      return {
        status: 'valid',
        metadata: {
          pid: parsed.pid,
          nonce: parsed.nonce,
          startedAt: parsed.startedAt,
          cwd: parsed.cwd,
          adapterName: parsed.adapterName,
        },
      };
    } catch {
      return { status: 'corrupt', linkedAtMs };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { status: 'missing' };
    }
    return { status: 'unreadable' };
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

export async function inspectBridgeLock(
  stateDir: string,
  adapterName = 'feishu',
  checkAlive: (pid: number) => boolean = isProcessAlive,
): Promise<BridgeLockInspection> {
  const lockPath = persistentLockFilePath(stateDir, adapterName);
  const result = await readLockMetadata(lockPath);
  if (result.status === 'missing') {
    return { running: false, stale: false };
  }
  if (result.status !== 'valid') {
    return { running: false, stale: result.status === 'corrupt' };
  }
  const alive = checkAlive(result.metadata.pid);
  return {
    running: alive,
    stale: !alive,
    metadata: result.metadata,
  };
}

/**
 * Write complete JSON metadata into a temporary file once so retry loops can
 * atomically `link()` it onto `lockPath` without repeated `fsync()` calls or
 * exposing an empty (0-byte) lock file.
 */
async function prepareLockTempFile(
  lockPath: string,
  metadata: BridgeLockMetadata,
): Promise<string> {
  const dir = dirname(lockPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = join(dir, `.lock-${metadata.pid}-${metadata.nonce}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    await handle.writeFile(`${JSON.stringify(metadata, null, 2)}\n`, 'utf-8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    return tempPath;
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function tryLinkPreparedLock(tempPath: string, lockPath: string): Promise<boolean> {
  try {
    await link(tempPath, lockPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

async function releaseOwnedLock(lockPath: string, owner: BridgeLockMetadata): Promise<void> {
  const current = await readLockMetadata(lockPath);
  if (
    current.status === 'valid' &&
    current.metadata.pid === owner.pid &&
    current.metadata.nonce === owner.nonce
  ) {
    await rm(lockPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Reclaim a lock only when it is provably stale (dead owner PID, or corrupt past grace window).
 * Serializes stale re-check and unlink behind a short-lived exclusive `.reclaim` guard so a
 * live owner's lock is never moved or unlinked by a concurrent reclaimer.
 */
async function tryReclaimStaleLock(
  lockPath: string,
  checkAlive: (pid: number) => boolean,
  corruptGraceMs: number,
): Promise<{ reclaimed: boolean; liveOwner?: BridgeLockMetadata }> {
  const existing = await readLockMetadata(lockPath);
  if (existing.status === 'missing') {
    return { reclaimed: true };
  }
  if (existing.status === 'unreadable') {
    return { reclaimed: false };
  }
  if (existing.status === 'valid' && checkAlive(existing.metadata.pid)) {
    return { reclaimed: false, liveOwner: existing.metadata };
  }
  if (existing.status === 'corrupt' && Date.now() - existing.linkedAtMs < corruptGraceMs) {
    return { reclaimed: false };
  }

  const reclaimPath = `${lockPath}.reclaim`;
  let guard: Awaited<ReturnType<typeof open>> | undefined;
  try {
    guard = await open(
      reclaimPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    await guard.close();
    guard = undefined;
  } catch (error) {
    if (guard) await guard.close().catch(() => undefined);
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
      const info = await stat(reclaimPath).catch(() => undefined);
      if (info && Date.now() - Math.max(info.mtimeMs, info.ctimeMs) >= corruptGraceMs) {
        await rm(reclaimPath, { force: true }).catch(() => undefined);
      }
      return { reclaimed: false };
    }
    return { reclaimed: false };
  }

  try {
    const current = await readLockMetadata(lockPath);
    if (current.status === 'missing') {
      // Lock was released before we entered the guard; do not unlink in case a new owner links next.
      return { reclaimed: true };
    }
    if (current.status === 'unreadable') {
      return { reclaimed: false };
    }
    if (current.status === 'valid' && checkAlive(current.metadata.pid)) {
      return { reclaimed: false, liveOwner: current.metadata };
    }
    if (current.status === 'corrupt' && Date.now() - current.linkedAtMs < corruptGraceMs) {
      return { reclaimed: false };
    }
    await rm(lockPath, { force: true });
    return { reclaimed: true };
  } finally {
    await rm(reclaimPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Acquire an exclusive single-owner lock for a persistent bridge instance.
 * Stale locks from dead processes are reclaimed atomically without TOCTOU races.
 */
export async function acquireBridgeLock(options: {
  stateDir: string;
  cwd: string;
  adapterName?: string;
  pid?: number;
  checkAlive?: (pid: number) => boolean;
  corruptGraceMs?: number;
}): Promise<BridgeLockHandle> {
  const adapterName = options.adapterName ?? 'feishu';
  const pid = options.pid ?? process.pid;
  const checkAlive = options.checkAlive ?? isProcessAlive;
  const corruptGraceMs = options.corruptGraceMs ?? CORRUPT_LOCK_GRACE_MS;
  const lockPath = persistentLockFilePath(options.stateDir, adapterName);

  const metadata: BridgeLockMetadata = {
    pid,
    nonce: randomUUID(),
    startedAt: new Date().toISOString(),
    cwd: resolve(options.cwd),
    adapterName,
  };

  const tempPath = await prepareLockTempFile(lockPath, metadata);
  try {
    for (let attempt = 0; attempt < LOCK_STALE_RETRY_LIMIT; attempt++) {
      if (await tryLinkPreparedLock(tempPath, lockPath)) {
        let released = false;
        return {
          path: lockPath,
          metadata,
          async release() {
            if (released) return;
            released = true;
            await releaseOwnedLock(lockPath, metadata);
          },
        };
      }
      const reclaim = await tryReclaimStaleLock(lockPath, checkAlive, corruptGraceMs);
      if (reclaim.liveOwner) {
        throw new Error(
          `Persistent bridge for "${adapterName}" is already running (pid ${reclaim.liveOwner.pid}).`,
        );
      }
      if (!reclaim.reclaimed) {
        await new Promise((r) => setTimeout(r, STATE_LOCK_WAIT_MS));
      }
    }
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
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
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
  const owner: BridgeLockMetadata = {
    pid: process.pid,
    nonce: randomUUID(),
    startedAt: new Date().toISOString(),
    cwd: dirname(lockPath),
    adapterName: 'state',
  };
  const tempPath = await prepareLockTempFile(lockPath, owner);
  try {
    while (true) {
      if (await tryLinkPreparedLock(tempPath, lockPath)) {
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          await releaseOwnedLock(lockPath, owner);
        };
      }
      await tryReclaimStaleLock(lockPath, isProcessAlive, CORRUPT_LOCK_GRACE_MS);
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for persistent state lock at "${lockPath}".`);
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, STATE_LOCK_WAIT_MS));
    }
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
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
