import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { SafeToolError, ValidationError } from '@amaster.ai/pi-shared';
import lockfile from 'proper-lockfile';
import {
  isCanonicalMemoryEntries,
  type MemoryDraftChange,
  type MemoryStore,
  type MemoryTarget,
  sameMemoryEntries,
  writeFileAtomic,
} from './store.js';

export type DreamDraftChanges = Partial<Record<MemoryTarget, MemoryDraftChange>>;

export interface DreamDraft {
  id: string;
  changes: DreamDraftChanges;
  applied: MemoryTarget[];
}

type StoredDraft = DreamDraft & { nonce: string };

const TARGETS = ['memory', 'user'] as const;
const MAX_DRAFT_BYTES = 50 * 1024;
const APPLIED_TARGET_BYTES = JSON.stringify(TARGETS).length - 2;

export function dreamProjectKey(sessionDir: string): string {
  return createHash('sha256').update(resolve(sessionDir)).digest('hex');
}

function draftPath(memoryDir: string, projectKey: string): string {
  if (!/^[a-f0-9]{64}$/.test(projectKey)) {
    throw new ValidationError('Invalid project for memory draft.');
  }
  return join(memoryDir, `.dream-draft-${projectKey}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEntryList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_DRAFT_BYTES && isCanonicalMemoryEntries(value);
}

function parseChanges(value: unknown): DreamDraftChanges {
  if (!isRecord(value)) throw new ValidationError('Invalid Dreaming draft changes.');
  const changes: DreamDraftChanges = {};
  let bytes = 0;
  for (const target of TARGETS) {
    const change = value[target];
    if (change === undefined) continue;
    if (!isRecord(change) || !isEntryList(change.before) || !isEntryList(change.after)) {
      throw new ValidationError('Invalid Dreaming draft entries.');
    }
    if (!sameMemoryEntries(change.before, change.after)) {
      changes[target] = { before: change.before, after: change.after };
      for (const entries of [change.before, change.after]) {
        for (const entry of entries) {
          bytes += Buffer.byteLength(entry);
          if (bytes > MAX_DRAFT_BYTES) {
            throw new ValidationError('The Dreaming draft exceeds its size limit.');
          }
        }
      }
    }
  }
  return changes;
}

function draftId(projectKey: string, nonce: string, changes: DreamDraftChanges): string {
  return createHash('sha256')
    .update(JSON.stringify([projectKey, nonce, changes]))
    .digest('hex')
    .slice(0, 32);
}

async function readStoredDraft(file: string, projectKey: string): Promise<StoredDraft | undefined> {
  try {
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile() || metadata.size > MAX_DRAFT_BYTES) {
        throw new Error('Unreadable or oversized memory draft');
      }
      const bytes = Buffer.alloc(metadata.size + 1);
      let size = 0;
      while (size < bytes.length) {
        const chunk = await handle.read(bytes, size, bytes.length - size, null);
        if (!chunk.bytesRead) break;
        size += chunk.bytesRead;
      }
      if (size !== metadata.size) throw new Error('Memory draft changed while reading');
      const raw: unknown = JSON.parse(bytes.subarray(0, size).toString('utf8'));
      if (
        !isRecord(raw) ||
        typeof raw.nonce !== 'string' ||
        !/^[a-f0-9]{32}$/.test(raw.nonce) ||
        !Array.isArray(raw.applied)
      )
        throw new Error('Invalid memory draft');

      const changes = parseChanges(raw.changes);
      const id = draftId(projectKey, raw.nonce, changes);
      const rawApplied = raw.applied;
      const applied = TARGETS.filter((target) => changes[target] && rawApplied.includes(target));
      if (raw.id !== id || applied.length !== rawApplied.length || !Object.keys(changes).length) {
        throw new Error('Invalid memory draft ID or state');
      }
      return { id, nonce: raw.nonce, changes, applied };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new SafeToolError(
      'Read Dreaming draft',
      error,
      'Restore a readable draft file in the memory directory before retrying.',
    );
  }
}

export async function readDreamDraft(
  memoryDir: string,
  projectKey: string,
): Promise<DreamDraft | undefined> {
  const stored = await readStoredDraft(draftPath(memoryDir, projectKey), projectKey);
  if (stored) return { id: stored.id, changes: stored.changes, applied: stored.applied };
}

async function withDraftLock<T>(file: string, run: () => Promise<T>): Promise<T> {
  try {
    await mkdir(dirname(file), { recursive: true });
    const release = await lockfile.lock(file, {
      realpath: false,
      retries: { retries: 4, minTimeout: 25, maxTimeout: 100 },
      stale: 30_000,
    });
    try {
      return await run();
    } finally {
      await release();
    }
  } catch (error) {
    if (error instanceof SafeToolError) throw error;
    throw new SafeToolError(
      'Update Dreaming draft',
      error,
      'Check access to the memory directory before retrying.',
    );
  }
}

async function writeDraft(file: string, draft: StoredDraft, signal?: AbortSignal): Promise<void> {
  const content = JSON.stringify(draft);
  // Reserve space for approval bookkeeping before publishing the immutable changes.
  if (
    Buffer.byteLength(content) + (draft.applied.length ? 0 : APPLIED_TARGET_BYTES) >
    MAX_DRAFT_BYTES
  ) {
    throw new ValidationError('The Dreaming draft exceeds its size limit.');
  }
  await writeFileAtomic(file, content, { mode: 0o600, ...(signal ? { signal } : {}) });
}

export async function saveDreamDraft(
  memoryDir: string,
  projectKey: string,
  proposed: DreamDraftChanges,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const changes = parseChanges(proposed);
  if (!Object.keys(changes).length) return;
  const file = draftPath(memoryDir, projectKey);
  await withDraftLock(file, async () => {
    if (await readStoredDraft(file, projectKey)) {
      throw new ValidationError('A Dreaming draft already awaits review.');
    }
    signal?.throwIfAborted();
    const nonce = randomBytes(16).toString('hex');
    await writeDraft(
      file,
      { id: draftId(projectKey, nonce, changes), nonce, changes, applied: [] },
      signal,
    );
  });
}

export async function applyDreamDraft(
  store: MemoryStore,
  projectKey: string,
  id: string,
  target: MemoryTarget,
): Promise<'applied' | 'already_applied' | 'missing' | 'target_missing' | 'conflict' | 'invalid'> {
  const file = draftPath(store.dir, projectKey);
  return withDraftLock(file, async () => {
    const draft = await readStoredDraft(file, projectKey);
    if (!draft || draft.id !== id) return 'missing';
    const change = draft.changes[target];
    if (!change) return 'target_missing';
    if (draft.applied.includes(target)) return 'already_applied';

    const result = await store.applyDreamChange(target, change);
    if (result !== 'applied' && result !== 'already_applied') return result;
    const applied = [...draft.applied, target];
    try {
      if (applied.length === Object.keys(draft.changes).length) await unlink(file);
      else await writeDraft(file, { ...draft, applied });
    } catch (error) {
      throw new SafeToolError(
        'Finish Dreaming approval',
        error,
        'The memory target already matches the draft. Retry this approval to update the draft status.',
      );
    }
    return result;
  });
}

export async function discardDreamDraft(
  memoryDir: string,
  projectKey: string,
  id: string,
): Promise<boolean> {
  const file = draftPath(memoryDir, projectKey);
  return withDraftLock(file, async () => {
    const draft = await readStoredDraft(file, projectKey);
    if (!draft || draft.id !== id) return false;
    await unlink(file);
    return true;
  });
}
