/**
 * Algorithmic deduplication for pi-memory-mem0 vector store.
 *
 * Normalizes content, identifies exact duplicates (case-insensitive, whitespace-collapsed),
 * deletes the older entries, and keeps only the most recently updated.
 *
 * All modes use the provider interface. In embedded mode the configured
 * vector store is the source of truth and its IDs remain stable across restarts.
 */
import { ValidationError } from '@amaster.ai/pi-shared';
import {
  createMem0Provider,
  deletionError,
  deletionRefused,
  type Mem0Provider,
  type ProviderResolver,
} from './provider.js';
import type { Mem0ExtensionConfig, MemoryItem } from './types.js';

export interface DedupOptions {
  userId: string;
  agentId?: string;
  config: Mem0ExtensionConfig;
  resolveProvider?: ProviderResolver;
  signal?: AbortSignal;
  dryRun?: boolean;
  approve?: (preview: DedupResult, duplicateIds: readonly string[]) => boolean | Promise<boolean>;
}

export interface DedupResult {
  total: number;
  duplicatesFound: number;
  duplicatesRemoved: number;
  deleteFailures: number;
}

export async function dedupMemories(opts: DedupOptions): Promise<DedupResult> {
  const { config, resolveProvider } = opts;

  const provider = await createMem0Provider({
    config,
    ...(resolveProvider ? { resolveProvider } : {}),
  });
  return dedupProviderMemories(provider, opts);
}

export async function dedupProviderMemories(
  provider: Mem0Provider,
  opts: Pick<DedupOptions, 'userId' | 'agentId' | 'signal' | 'dryRun' | 'approve'> & {
    revalidate?: boolean;
  },
): Promise<DedupResult> {
  const { userId, agentId, signal, dryRun = false, approve } = opts;
  const scope = {
    userId,
    ...(agentId ? { agentId } : {}),
    ...(signal ? { signal } : {}),
  };
  if (!provider.getDedupGroups) {
    throw new Error('The configured Mem0 provider does not support safe deduplication.');
  }
  signal?.throwIfAborted();
  const groups = await provider.getDedupGroups(scope);
  signal?.throwIfAborted();
  const plan = deletionPlan(groups, signal);
  const total = groups.reduce((count, group) => count + group.length, 0);
  const preview = {
    total,
    duplicatesFound: plan.size,
    duplicatesRemoved: 0,
    deleteFailures: 0,
  };
  if (dryRun) return preview;
  if (approve) {
    const approved = await approve(preview, [...plan.keys()]);
    signal?.throwIfAborted();
    if (!approved) return preview;
  }
  if (!plan.size) return preview;

  const release = provider.claimDeletion?.(
    plan.keys(),
    Array.from(plan.values(), (entry) => entry.keep),
  );
  const unconfirmed: string[] = [];
  try {
    if (approve && opts.revalidate) {
      const current = deletionPlan(await provider.getDedupGroups(scope), signal);
      signal?.throwIfAborted();
      for (const [id, original] of plan) {
        const match = current.get(id);
        if (match?.keep !== original.keep || match.text !== original.text) {
          throw new ValidationError(
            'Mem0 dedup records changed during approval. No deletions were started. Preview duplicates again.',
          );
        }
      }
    }

    let removed = 0;
    let failures = 0;
    let firstFailure: unknown;
    for (const id of plan.keys()) {
      signal?.throwIfAborted();
      try {
        await (signal ? provider.delete(id, { signal }) : provider.delete(id));
      } catch (error) {
        firstFailure ??= error;
        if (release && !deletionRefused(error)) unconfirmed.push(id);
        signal?.throwIfAborted();
        failures++;
        continue;
      }
      signal?.throwIfAborted();
      removed++;
    }

    if (release && failures) {
      const outcome = unconfirmed.length
        ? `The outcome is unknown for ${unconfirmed.length}. Inspect stored memories before retrying.`
        : 'The server refused the remaining deletions.';
      throw deletionError(
        'Mem0 dedup',
        firstFailure,
        `Removed ${removed} of ${plan.size}. ${outcome}`,
      );
    }
    return {
      total,
      duplicatesFound: plan.size,
      duplicatesRemoved: removed,
      deleteFailures: failures,
    };
  } finally {
    release?.(unconfirmed);
  }
}

type Duplicate = { keep: string; text: string };

function deletionPlan(scopes: MemoryItem[][], signal?: AbortSignal) {
  const memoryIds = new Set<string>();
  for (const item of scopes.flat()) {
    signal?.throwIfAborted();
    const { id } = item;
    if (!id || /\s/.test(id) || memoryIds.has(id)) {
      throw new Error('Mem0 dedup received an invalid or duplicate memory ID.');
    }
    memoryIds.add(id);
    if (!item.memory.trim()) {
      throw new Error('Mem0 dedup received empty memory content.');
    }
  }
  const plan = new Map<string, Duplicate>();
  for (const scope of scopes) findDuplicates(scope, plan, signal);
  return plan;
}

// Resolve each entity scope separately and retain the approved survivor.
function findDuplicates(
  allMemories: MemoryItem[],
  plan: Map<string, Duplicate>,
  signal?: AbortSignal,
) {
  const groups = new Map<string, MemoryItem[]>();

  for (const item of allMemories) {
    signal?.throwIfAborted();
    const normalized = item.memory.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
    const group = groups.get(normalized);
    if (group) group.push(item);
    else groups.set(normalized, [item]);
  }

  for (const [text, group] of groups) {
    if (group.length < 2) continue;
    const [first, ...rest] = group;
    if (!first) continue;
    let newest = first;
    let newestTime = memoryTime(first);
    const times = new Set([newestTime]);
    for (const item of rest) {
      signal?.throwIfAborted();
      const time = memoryTime(item);
      if (times.has(time)) {
        throw new Error('Mem0 dedup cannot determine the newest duplicate.');
      }
      times.add(time);
      if (time > newestTime) {
        newest = item;
        newestTime = time;
      }
    }
    for (const item of group) if (item !== newest) plan.set(item.id, { keep: newest.id, text });
  }
}

function memoryTime(item: MemoryItem): number {
  const timestamp = item.updated_at ?? item.created_at;
  const time = timestamp ? new Date(timestamp).getTime() : Number.NaN;
  if (!Number.isFinite(time)) {
    throw new Error('Mem0 dedup cannot determine the newest duplicate.');
  }
  return time;
}
