/**
 * Dreaming state persistence — tracks when the last consolidation ran.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SafeToolError } from '@amaster.ai/pi-shared';
import { resolveHome } from '@amaster.ai/pi-shared/settings';
import { writeFileAtomic } from './store.js';

export interface DreamScanCursor {
  path: string;
  modified: number;
}

interface RoamProgress {
  lastConsolidatedAt: string;
  lastSessionCount: number;
}

export const MAX_PENDING_ROAM = 32;

export interface DreamingState {
  pendingRoam?: Record<string, RoamProgress>;
  scanCursor?: DreamScanCursor;
  lastConsolidatedAt: string | null;
  lastSessionCount: number;
}

const STATE_FILE = 'memories/dreaming-state.json';

function statePath(memoryDir?: string): string {
  return memoryDir ? join(memoryDir, 'dreaming-state.json') : join(resolveHome(), STATE_FILE);
}

export async function readDreamingState(memoryDir?: string): Promise<DreamingState> {
  try {
    const raw = await readFile(statePath(memoryDir), 'utf-8');
    const state = JSON.parse(raw) as DreamingState | null;
    if (
      !state ||
      typeof state !== 'object' ||
      Array.isArray(state) ||
      !(
        state.lastConsolidatedAt === null ||
        (typeof state.lastConsolidatedAt === 'string' &&
          Number.isFinite(Date.parse(state.lastConsolidatedAt)))
      ) ||
      !Number.isInteger(state.lastSessionCount) ||
      state.lastSessionCount < 0 ||
      (state.pendingRoam !== undefined &&
        (!state.pendingRoam ||
          typeof state.pendingRoam !== 'object' ||
          Array.isArray(state.pendingRoam) ||
          Object.keys(state.pendingRoam).length > MAX_PENDING_ROAM ||
          Object.entries(state.pendingRoam).some(
            ([key, value]) =>
              !/^[a-f0-9]{64}$/.test(key) ||
              !value ||
              typeof value.lastConsolidatedAt !== 'string' ||
              !Number.isFinite(Date.parse(value.lastConsolidatedAt)) ||
              !Number.isInteger(value.lastSessionCount) ||
              value.lastSessionCount < 0,
          ))) ||
      (state.scanCursor !== undefined &&
        (!state.scanCursor ||
          typeof state.scanCursor.path !== 'string' ||
          !Number.isFinite(state.scanCursor.modified)))
    )
      throw new Error('Invalid checkpoint schema');
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { lastConsolidatedAt: null, lastSessionCount: 0 };
    throw new SafeToolError(
      'Read memory consolidation checkpoint',
      error,
      'The checkpoint is unreadable or malformed. Restore it before running consolidation; progress was not reset.',
    );
  }
}

export async function writeDreamingState(state: DreamingState, memoryDir?: string): Promise<void> {
  await writeFileAtomic(statePath(memoryDir), JSON.stringify(state, null, 2));
}

function sessionKey(dir: string) {
  return createHash('sha256').update(dir).digest('hex');
}

// Commit both watermarks in one rename before copying progress to the session.
// Keep the receipt through intervening CLI scans until the session write succeeds.
export async function saveRoamProgress(
  memoryDir: string,
  stateDir: string,
  progress: RoamProgress,
  files?: DreamingState,
) {
  const key = sessionKey(stateDir);
  if (files) {
    files.pendingRoam = { ...files.pendingRoam, [key]: progress };
    await writeDreamingState(files, memoryDir);
  }
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeDreamingState(progress, stateDir);
  if (files) await clearPending(memoryDir, files, key);
}

async function clearPending(memoryDir: string, files: DreamingState, key: string) {
  delete files.pendingRoam![key];
  if (!Object.keys(files.pendingRoam!).length) delete files.pendingRoam;
  await writeDreamingState(files, memoryDir);
}

export async function recoverRoamProgress(
  memoryDir: string,
  stateDir: string,
  files?: DreamingState,
) {
  const recent = await readDreamingState(stateDir);
  const key = sessionKey(stateDir);
  const pending = files?.pendingRoam?.[key];
  if (files && pending) {
    if (!recent.lastConsolidatedAt || recent.lastConsolidatedAt < pending.lastConsolidatedAt) {
      await saveRoamProgress(memoryDir, stateDir, pending);
      Object.assign(recent, pending);
    }
    await clearPending(memoryDir, files, key);
  }
  return recent;
}
