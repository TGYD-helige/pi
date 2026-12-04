/**
 * Dreaming state persistence — tracks when the last consolidation ran.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { SafeToolError } from '@amaster.ai/pi-shared';
import { resolveHome } from '@amaster.ai/pi-shared/settings';
import { writeFileAtomic } from './store.js';

export interface DreamScanCursor {
  path: string;
  modified: number;
}

export interface DreamingState {
  scanCursor?: DreamScanCursor;
  lastConsolidatedAt: string | null;
  lastSessionCount: number;
}

const MAX_EVIDENCE_STATE_BYTES = 32 * 1024;

export function dreamProjectKey(sessionDir: string): string {
  return createHash('sha256').update(resolve(sessionDir)).digest('hex');
}

function statePath(memoryDir?: string, evidenceProjectKey?: string): string {
  const directory = memoryDir ?? join(resolveHome(), 'memories');
  if (evidenceProjectKey === undefined) return join(directory, 'dreaming-state.json');
  if (!/^[a-f0-9]{64}$/.test(evidenceProjectKey)) throw new Error('Invalid dreaming project key');
  return join(directory, `.dreaming-evidence-${evidenceProjectKey}.json`);
}

export async function readDreamingState(
  memoryDir?: string,
  evidenceProjectKey?: string,
  signal?: AbortSignal,
): Promise<DreamingState> {
  try {
    const file = statePath(memoryDir, evidenceProjectKey);
    const raw =
      evidenceProjectKey === undefined
        ? await readFile(file, 'utf-8')
        : await readEvidenceState(file, signal);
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

async function readEvidenceState(path: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_EVIDENCE_STATE_BYTES)
      throw new Error('Invalid evidence checkpoint file');
    const buffer = Buffer.alloc(MAX_EVIDENCE_STATE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    signal?.throwIfAborted();
    if (length > MAX_EVIDENCE_STATE_BYTES) throw new Error('Evidence checkpoint exceeds its limit');
    return buffer.subarray(0, length).toString('utf-8');
  } finally {
    await file.close();
  }
}

export async function writeDreamingState(
  state: DreamingState,
  memoryDir?: string,
  { evidenceProjectKey, signal }: { evidenceProjectKey?: string; signal?: AbortSignal } = {},
): Promise<void> {
  await writeFileAtomic(statePath(memoryDir, evidenceProjectKey), JSON.stringify(state, null, 2), {
    ...(evidenceProjectKey !== undefined ? { mode: 0o600 } : {}),
    ...(signal ? { signal } : {}),
  });
}
