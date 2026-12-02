import { constants } from 'node:fs';
import { mkdir, open, opendir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { SafeToolError, ValidationError } from '@amaster.ai/pi-shared';
import { resolveConfigDir } from '@amaster.ai/pi-shared/settings';
import { redactMemoryText } from '@amaster.ai/pi-shared/threat-patterns';
import {
  migrateSessionEntries,
  parseSessionEntries,
  type SessionEntry,
  type SessionMessageEntry,
} from '@earendil-works/pi-coding-agent';
import lockfile from 'proper-lockfile';
import {
  type ConsolidationModelRegistry,
  type DreamTurn,
  runConsolidation,
} from './consolidation.js';
import { dreamProjectKey, readDreamDraft } from './dream-draft.js';
import {
  type DreamingState,
  type DreamScanCursor,
  readDreamingState,
  writeDreamingState,
} from './dreaming-state.js';
import { evidenceExcerpt, historyExcerpt, MAX_EVIDENCE_RESULTS_PER_TURN } from './history-text.js';

export interface DreamingConfig {
  enabled?: boolean;
  minHoursSinceLastRun?: number;
  minTurnsSinceLastRun?: number;
  /** @deprecated Use minTurnsSinceLastRun. */
  minSessionsSinceLastRun?: number;
  model?: { provider: string; model: string };
  /** Tool names whose recorded text may be sent to the dreaming model. */
  toolEvidenceTools?: readonly string[];
}

export interface ToolEvidenceApproval {
  model: NonNullable<DreamingConfig['model']>;
  toolNames: readonly string[];
}

export interface RunDreamOptions {
  dreaming?: DreamingConfig;
  /** Approval from user or host settings, checked against the selected model. */
  toolEvidenceApproval?: ToolEvidenceApproval;
  /** Refresh user or host approval before reading and sending tool evidence. */
  reloadToolEvidenceApproval?: (signal?: AbortSignal) => Promise<ToolEvidenceApproval | undefined>;
  evidenceMemoryLimits?: { memoryCharLimit: number; userCharLimit: number };
  memoryDir: string;
  modelRegistry: ConsolidationModelRegistry;
  /** Active session model; replaces the default model when `dreaming.model` is unset and Pi has no default credentials. */
  currentModel?: { provider: string; id: string };
  /** Current Pi session directory. */
  sessionDir?: string;
  /** Include sessions from every default Pi project directory. Default: false. */
  includeGlobalSessions?: boolean;
  signal?: AbortSignal;
}

const DEFAULT_MIN_HOURS = 24;
const DEFAULT_MIN_TURNS = 5;
const DEFAULT_MODEL = { provider: 'openai', model: 'gpt-4.1-mini' };
const PROJECT_EVIDENCE_TIMEOUT_MS = 120_000;
const EVIDENCE_TOOL_NAME = /^[a-zA-Z0-9._:-]{1,128}$/;

type PendingDreamWork = { active?: Promise<unknown> };
type ProjectEvidence = {
  approvedTools: ReadonlySet<string>;
  authorize: (signal?: AbortSignal) => Promise<boolean>;
};

/** Run ordinary consolidation and check for project evidence ready for a draft. */
export async function runDream(options: RunDreamOptions): Promise<boolean> {
  const config = options.dreaming ?? {};
  if (config.enabled === false || options.signal?.aborted) return false;

  const registry = options.modelRegistry;
  const { currentModel } = options;
  let modelConfig = config.model ?? DEFAULT_MODEL;
  let model = registry.find(modelConfig.provider, modelConfig.model);
  // Without a configured model, use the active one rather than a default that has no credentials.
  if (!config.model && currentModel && (!model || registry.hasConfiguredAuth?.(model) === false)) {
    model = currentModel;
    modelConfig = { provider: currentModel.provider, model: currentModel.id };
  }
  if (!model) return false;

  const approval =
    options.toolEvidenceApproval ??
    (config.model && Array.isArray(config.toolEvidenceTools)
      ? { model: config.model, toolNames: config.toolEvidenceTools }
      : undefined);
  const matchesSelectedModel = (
    candidate: ToolEvidenceApproval | undefined,
  ): candidate is ToolEvidenceApproval =>
    candidate?.model.provider === modelConfig.provider &&
    candidate.model.model === modelConfig.model;
  const approvedTools = new Set(
    matchesSelectedModel(approval)
      ? approval.toolNames.filter(
          (name) => typeof name === 'string' && EVIDENCE_TOOL_NAME.test(name),
        )
      : [],
  );
  const authorizeEvidence = async (signal?: AbortSignal): Promise<boolean> => {
    if (signal?.aborted) return false;
    if (!options.reloadToolEvidenceApproval) return true;
    try {
      const fresh = await options.reloadToolEvidenceApproval(signal);
      return (
        !signal?.aborted &&
        matchesSelectedModel(fresh) &&
        Array.isArray(fresh.toolNames) &&
        [...approvedTools].every((name) => fresh.toolNames.includes(name))
      );
    } catch (error) {
      if (signal?.aborted) return false;
      throw new SafeToolError(
        'Refresh Dreaming tool evidence approval',
        error,
        'Check the user or host settings before retrying tool evidence.',
      );
    }
  };

  await mkdir(options.memoryDir, { recursive: true });

  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockfile.lock(options.memoryDir, { retries: 0, stale: 30_000 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') return false;
    throw error;
  }

  const pending: PendingDreamWork = {};
  async function runPass(evidenceProjectKey?: string): Promise<boolean> {
    if (options.signal?.aborted) return false;
    const signal = evidenceProjectKey
      ? AbortSignal.any([
          AbortSignal.timeout(PROJECT_EVIDENCE_TIMEOUT_MS),
          ...(options.signal ? [options.signal] : []),
        ])
      : options.signal;
    const ready = async () => {
      const state = await readDreamingState(options.memoryDir, evidenceProjectKey, signal);
      const now = Date.now();
      const minHours = config.minHoursSinceLastRun ?? DEFAULT_MIN_HOURS;
      if (state.lastConsolidatedAt && !state.scanCursor) {
        const elapsed = now - new Date(state.lastConsolidatedAt).getTime();
        if (elapsed < minHours * 60 * 60 * 1000) return undefined;
      }
      if (signal?.aborted) return undefined;
      if (evidenceProjectKey && (await readDreamDraft(options.memoryDir, evidenceProjectKey)))
        return undefined;
      return { state, now };
    };
    const plan =
      evidenceProjectKey && signal ? await waitForDreamWork(ready, signal, pending) : await ready();
    if (!plan || signal?.aborted) return false;
    const { state, now } = plan;

    const inputs = await readDreamInputs(
      options,
      state,
      model,
      pending,
      signal,
      evidenceProjectKey ? { approvedTools, authorize: authorizeEvidence } : undefined,
    );
    if (!inputs || signal?.aborted) return false;
    const { turns, turnCount, credentials } = inputs;
    const { scanCursor: _previousCursor, ...previous } = state;
    const progress = {
      ...previous,
      lastSessionCount: turnCount,
      ...(inputs.hasMore && inputs.cursor
        ? { scanCursor: inputs.cursor }
        : { lastConsolidatedAt: new Date(now).toISOString() }),
    };
    const saveProgress = async () => {
      if (signal?.aborted) return false;
      try {
        await writeDreamingState(progress, options.memoryDir, {
          ...(evidenceProjectKey ? { evidenceProjectKey } : {}),
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        if (!signal?.aborted) throw error;
        return false;
      }
      return true;
    };
    if (turns.length === 0) {
      if (state.scanCursor || (evidenceProjectKey ? inputs.cursor : inputs.hasMore)) {
        await saveProgress();
        return false;
      }
      if (evidenceProjectKey) return false;
    }
    // Finish a paged scan even when its final batch has fewer than the normal gate.
    const minTurns =
      config.minTurnsSinceLastRun ?? config.minSessionsSinceLastRun ?? DEFAULT_MIN_TURNS;
    if (!evidenceProjectKey && turnCount < (state.scanCursor || inputs.hasMore ? 1 : minTurns))
      return false;

    const consolidate = () =>
      runConsolidation({
        memoryDir: options.memoryDir,
        turns,
        modelConfig,
        modelRegistry: {
          find: () => model,
          getApiKeyAndHeaders: async () => credentials,
          ...(registry.streamSimple ? { streamSimple: registry.streamSimple.bind(registry) } : {}),
        },
        ...(signal ? { signal } : {}),
        ...(evidenceProjectKey
          ? {
              evidenceDraftProjectKey: evidenceProjectKey,
              authorizeEvidence,
              ...(options.evidenceMemoryLimits
                ? { evidenceMemoryLimits: options.evidenceMemoryLimits }
                : {}),
            }
          : {}),
      });
    const succeeded =
      evidenceProjectKey && signal
        ? await waitForDreamWork(consolidate, signal, pending)
        : await consolidate();

    return Boolean(succeeded && (await saveProgress()));
  }
  try {
    // Snapshot a draft after any ordinary writes made by this invocation.
    const ordinary = await runPass().then(
      (completed) => ({ completed }),
      (error: unknown) => ({ error }),
    );
    const evidence =
      !pending.active && options.sessionDir && approvedTools.size
        ? await runPass(dreamProjectKey(options.sessionDir))
        : false;
    if ('error' in ordinary) throw ordinary.error;
    return ordinary.completed || evidence;
  } finally {
    const unlock = async () => {
      try {
        await release();
      } catch {
        console.error('[pi-memory] unable to release dreaming lock');
      }
    };
    // Keep uncancellable reads and draft requests single-flight after the caller stops waiting.
    if (pending.active) void pending.active.then(unlock, unlock);
    else await unlock();
  }
}

// Consolidation already uses a recent transcript window; bound discovery and decoding too.
const MAX_SESSION_FILES = 32;
// Leave room to present five eligible turns from each file in the 8,000-character prompt.
const MAX_EVIDENCE_SESSION_FILES = 16;
const MAX_SESSION_BYTES = 256 * 1024;
const MAX_RECOVERY_BYTES = 8 * 1024 * 1024;
const SESSION_ENTRY_TYPES: Record<SessionEntry['type'], true> = {
  message: true,
  thinking_level_change: true,
  model_change: true,
  usage: true,
  compaction: true,
  branch_summary: true,
  custom: true,
  custom_message: true,
  context_edit: true,
  label: true,
  session_info: true,
};

function isBranchEntry(value: unknown): value is SessionEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  const basic =
    typeof entry.type === 'string' &&
    Object.hasOwn(SESSION_ENTRY_TYPES, entry.type) &&
    typeof entry.id === 'string' &&
    entry.id.length > 0 &&
    (entry.parentId === null ||
      (typeof entry.parentId === 'string' && entry.parentId.length > 0)) &&
    typeof entry.timestamp === 'string' &&
    Number.isFinite(Date.parse(entry.timestamp));
  if (!basic) return false;
  if (entry.type !== 'message') return true;
  if (!entry.message || typeof entry.message !== 'object' || Array.isArray(entry.message))
    return false;
  const message = entry.message as { role?: unknown; content?: unknown };
  if (typeof message.role !== 'string' || !message.role) return false;
  if (message.role !== 'user' && message.role !== 'assistant') return true;
  const content = message.content;
  // Pi normalizes missing legacy content to an empty collection.
  if (content == null || typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  return content.every((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const part = item as Record<string, unknown>;
    return (
      typeof part.type === 'string' &&
      part.type.length > 0 &&
      (part.type !== 'text' || typeof part.text === 'string')
    );
  });
}

const INVALID_HISTORY =
  'Memory session history is malformed or its header exceeds the scan limit. Repair the session file before retrying; the checkpoint was not advanced.';

async function readDreamInputs(
  options: RunDreamOptions,
  state: DreamingState,
  model: unknown,
  pending: PendingDreamWork,
  lifetime?: AbortSignal,
  evidence?: ProjectEvidence,
) {
  const signal = AbortSignal.any([AbortSignal.timeout(5_000), ...(lifetime ? [lifetime] : [])]);
  return waitForDreamWork(
    async () => {
      const credentials = await options.modelRegistry.getApiKeyAndHeaders(model);
      if (!credentials.ok || signal.aborted) return undefined;
      if (evidence && !(await evidence.authorize(signal))) return undefined;
      if (signal.aborted) return undefined;
      const history = await scanPiSessionTurns(
        options.sessionDir,
        state.lastConsolidatedAt,
        !evidence && (options.includeGlobalSessions ?? false),
        signal,
        state.scanCursor,
        evidence?.approvedTools,
      ).catch((error) => {
        throw new SafeToolError(
          'Read memory session history',
          error,
          'Some history could not be read. The checkpoint was not advanced; restore access before retrying consolidation.',
        );
      });
      return signal.aborted ? undefined : { ...history, credentials };
    },
    signal,
    pending,
  );
}

async function waitForDreamWork<T>(
  start: () => Promise<T>,
  signal: AbortSignal,
  pending: PendingDreamWork,
): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  const operation = start();
  pending.active = operation;
  const clear = () => {
    delete pending.active;
  };
  void operation.then(clear, clear);
  let onAbort = () => {};
  const cancelled = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function* directoryEntries(path: string) {
  const dir = await opendir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return undefined;
  });
  if (dir) yield* dir;
}

async function scanPiSessionTurns(
  sessionDir: string | undefined,
  lastConsolidatedAt: string | null,
  includeGlobalSessions: boolean,
  signal?: AbortSignal,
  cursor?: DreamScanCursor,
  approvedTools?: ReadonlySet<string>,
) {
  const since = lastConsolidatedAt ? new Date(lastConsolidatedAt).getTime() : undefined;
  const activeSessionDir = sessionDir ? resolve(sessionDir) : undefined;
  const dirs = new Set(activeSessionDir ? [activeSessionDir] : []);
  if (includeGlobalSessions) {
    const root = join(resolveConfigDir(), 'sessions');
    for await (const entry of directoryEntries(root)) {
      if (signal?.aborted) return { turns: [], turnCount: 0, hasMore: false, cursor: undefined };
      if (entry.isDirectory() || entry.isSymbolicLink()) dirs.add(join(root, entry.name));
    }
  }
  const fileLimit = approvedTools ? MAX_EVIDENCE_SESSION_FILES : MAX_SESSION_FILES;
  const files: DreamScanCursor[] = [];
  const compare = (a: DreamScanCursor, b: DreamScanCursor) =>
    a.modified - b.modified || a.path.localeCompare(b.path);
  for (const dir of dirs) {
    for await (const entry of directoryEntries(dir)) {
      const name = entry.name;
      if (signal?.aborted) return { turns: [], turnCount: 0, hasMore: false, cursor: undefined };
      if (!name.endsWith('.jsonl') || (approvedTools && !entry.isFile())) continue;
      const path = join(dir, name);
      const metadata = await stat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (signal?.aborted) return { turns: [], turnCount: 0, hasMore: false, cursor: undefined };
      if (!metadata?.isFile() || (since !== undefined && metadata.mtimeMs <= since)) continue;
      const file = {
        path,
        modified: metadata.mtimeMs,
      };
      if (cursor && compare(file, cursor) <= 0) continue;
      files.push(file);
      files.sort(compare);
      if (files.length > fileLimit + 1) files.pop();
    }
  }
  const hasMore = files.length > fileLimit;
  if (hasMore) files.pop();
  const turns: DreamTurn[] = [];
  let turnCount = 0;
  for (const file of files) {
    if (signal?.aborted) return { turns: [], turnCount: 0, hasMore: false, cursor: undefined };
    const flags = approvedTools
      ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      : 'r';
    const handle = await open(file.path, flags).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!handle) continue;
    try {
      if (signal?.aborted) return { turns: [], turnCount: 0, hasMore: false, cursor: undefined };
      const metadata = await handle.stat();
      if (signal?.aborted) return { turns: [], turnCount: 0, hasMore: false, cursor: undefined };
      if (approvedTools && !metadata.isFile()) continue;
      let window = Math.min(metadata.size, MAX_SESSION_BYTES);
      for (;;) {
        const start = Math.max(0, metadata.size - window);
        const buffer = Buffer.alloc(Math.min(metadata.size, window));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
        if (signal?.aborted) return { turns: [], turnCount: 0, hasMore: false, cursor: undefined };
        let content = buffer.subarray(0, bytesRead).toString('utf8');
        if (start > 0) {
          const header = Buffer.alloc(64 * 1024);
          const first = await handle.read(header, 0, header.length, 0);
          const headerText = header.subarray(0, first.bytesRead).toString('utf8');
          const headerEnd = headerText.indexOf('\n');
          if (headerEnd < 0) throw new ValidationError(INVALID_HISTORY, 'configuration_error');
          const firstCompleteLine = content.indexOf('\n');
          content = `${headerText.slice(0, headerEnd)}\n${firstCompleteLine >= 0 ? content.slice(firstCompleteLine + 1) : ''}`;
        }
        if (signal?.aborted) return { turns: [], turnCount: 0, hasMore: false, cursor: undefined };
        const entries = parseSessionEntries(content);
        const header = entries[0];
        if (
          entries.length !== content.split('\n').filter((line) => line.trim()).length ||
          entries.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry)) ||
          header?.type !== 'session' ||
          typeof header.id !== 'string' ||
          !header.id
        ) {
          throw new ValidationError(INVALID_HISTORY, 'configuration_error');
        }
        if (
          header.version === 3 &&
          typeof header.parentSession === 'string' &&
          header.parentSession.length > 0
        ) {
          const first = entries[1];
          if (
            start > 0 &&
            first &&
            Object.hasOwn(first, 'id') &&
            !Object.hasOwn(first, 'parentId') &&
            window < MAX_RECOVERY_BYTES
          ) {
            // Recover the legacy boundary before attaching a continued fork's first modern entry.
            window = Math.min(metadata.size, MAX_RECOVERY_BYTES, window * 4);
            continue;
          }
          if (
            start > 0 &&
            window >= MAX_RECOVERY_BYTES &&
            first &&
            typeof first.id === 'string' &&
            first.id.length > 0 &&
            first.type !== 'session' &&
            !Object.hasOwn(first, 'parentId')
          ) {
            // A continued fork's legacy ancestor can lie outside the retained window.
            first.parentId = null;
          }
          let legacyEnd = 1;
          while (
            legacyEnd < entries.length &&
            !Object.hasOwn(entries[legacyEnd]!, 'id') &&
            !Object.hasOwn(entries[legacyEnd]!, 'parentId')
          )
            legacyEnd++;
          if (legacyEnd > 1) {
            // forkFrom copies v1 bodies under v3 headers; continued forks append modern entries.
            migrateSessionEntries([{ ...header, version: 1 }, ...entries.slice(1, legacyEnd)]);
            const next = entries[legacyEnd];
            if (
              next &&
              next.type !== 'session' &&
              Object.hasOwn(next, 'id') &&
              !Object.hasOwn(next, 'parentId')
            ) {
              next.parentId = (entries[legacyEnd - 1] as SessionEntry).id;
            }
          }
        }
        migrateSessionEntries(entries);
        const byId = new Map<string, SessionEntry>();
        let leaf: SessionEntry | undefined;
        for (const entry of entries) {
          if (entry === header) continue;
          if (!isBranchEntry(entry) || byId.has(entry.id)) {
            throw new ValidationError(INVALID_HISTORY, 'configuration_error');
          }
          byId.set(entry.id, entry);
          leaf = entry;
        }
        const seenIds = new Set<string>();
        for (const entry of byId.values()) {
          // A missing parent may precede the window; retained parents must precede their children.
          if (
            entry.parentId !== null &&
            !seenIds.has(entry.parentId) &&
            (start === 0 || byId.has(entry.parentId))
          ) {
            throw new ValidationError(INVALID_HISTORY, 'configuration_error');
          }
          seenIds.add(entry.id);
        }
        const branch: SessionEntry[] = [];
        while (leaf) {
          branch.push(leaf);
          leaf = leaf.parentId ? byId.get(leaf.parentId) : undefined;
        }
        const recovered = sessionEntriesToTurns(
          branch.reverse(),
          header.id,
          file.path,
          since,
          approvedTools,
        );
        const chars = recovered.reduce(
          (n, turn) => n + turn.userMessage.length + turn.assistantMessage.length,
          0,
        );
        if (
          start > 0 &&
          window < MAX_RECOVERY_BYTES &&
          recovered.length < DEFAULT_MIN_TURNS &&
          chars < 8000
        ) {
          window = Math.min(metadata.size, MAX_RECOVERY_BYTES, window * 4);
          continue;
        }
        const eligible = approvedTools
          ? recovered.filter((turn) => turn.toolResults?.length)
          : recovered;
        turnCount += eligible.length;
        turns.push(...eligible.slice(-DEFAULT_MIN_TURNS));
        turns.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
        break;
      }
    } finally {
      await handle.close();
    }
  }
  const last = files.at(-1);
  return {
    turns,
    turnCount,
    hasMore,
    cursor: last ? { path: last.path, modified: last.modified } : undefined,
  };
}

function sessionEntriesToTurns(
  entries: SessionEntry[],
  sessionId: string,
  sourceFile: string,
  since: number | undefined,
  toolEvidenceTools?: ReadonlySet<string>,
): DreamTurn[] {
  const turns: DreamTurn[] = [];
  const pendingToolCalls = new Map<string, string | null>();
  let pending:
    | {
        id: string;
        userMessage: string;
        assistantParts: string[];
        toolResults: Extract<SessionMessageEntry['message'], { role: 'toolResult' }>[];
        provider: string;
        model: string;
        completedAt: number;
      }
    | undefined;

  const flush = () => {
    if (!pending || pending.assistantParts.length === 0 || pending.completedAt <= (since ?? 0)) {
      pending = undefined;
      return;
    }
    turns.push({
      id: pending.id,
      sessionId,
      conversationId: sessionId,
      sourceFile,
      userMessage: historyExcerpt(redactMemoryText(pending.userMessage), 8000),
      assistantMessage: historyExcerpt(redactMemoryText(pending.assistantParts.join('\n')), 8000),
      ...(pending.toolResults.length
        ? {
            toolResults: pending.toolResults.map((result) => ({
              toolName: result.toolName,
              isError: result.isError,
              excerpt: evidenceExcerpt(messageText(result)),
            })),
          }
        : {}),
      model: { provider: pending.provider, model: pending.model },
      createdAt: new Date(pending.completedAt).toISOString(),
    });
    pending = undefined;
  };

  for (const entry of entries) {
    if (entry.type !== 'message') continue;
    if (entry.message.role === 'user') {
      flush();
      pendingToolCalls.clear();
      pending = {
        id: entry.id,
        userMessage: messageText(entry.message),
        assistantParts: [],
        toolResults: [],
        provider: 'unknown',
        model: 'unknown',
        completedAt: messageTimestamp(entry),
      };
    } else if (entry.message.role === 'assistant' && pending) {
      const text = messageText(entry.message);
      if (text) pending.assistantParts.push(text);
      pending.provider = entry.message.provider;
      pending.model = entry.message.model;
      pending.completedAt = messageTimestamp(entry);
      if (toolEvidenceTools?.size && Array.isArray(entry.message.content)) {
        for (const block of entry.message.content) {
          if (block.type !== 'toolCall' || typeof block.id !== 'string' || !block.id) continue;
          const approved = typeof block.name === 'string' && toolEvidenceTools.has(block.name);
          pendingToolCalls.set(
            block.id,
            approved && !pendingToolCalls.has(block.id) ? block.name : null,
          );
        }
      }
    } else if (
      entry.message.role === 'toolResult' &&
      pending &&
      typeof entry.message.toolName === 'string' &&
      typeof entry.message.toolCallId === 'string' &&
      pendingToolCalls.get(entry.message.toolCallId) === entry.message.toolName &&
      typeof entry.message.isError === 'boolean'
    ) {
      pendingToolCalls.set(entry.message.toolCallId, null);
      if (pending.toolResults.length === MAX_EVIDENCE_RESULTS_PER_TURN) pending.toolResults.shift();
      pending.toolResults.push(entry.message);
    }
  }
  flush();
  return turns;
}

function messageText(message: SessionMessageEntry['message']): string {
  if (!('content' in message)) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block): block is { type: 'text'; text: string } =>
      Boolean(
        block &&
          typeof block === 'object' &&
          block.type === 'text' &&
          typeof block.text === 'string',
      ),
    )
    .map((block) => block.text)
    .join('\n');
}

function messageTimestamp(entry: SessionMessageEntry): number {
  return typeof entry.message.timestamp === 'number'
    ? entry.message.timestamp
    : new Date(entry.timestamp).getTime();
}
