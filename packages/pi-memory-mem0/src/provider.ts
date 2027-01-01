import {
  classifyError,
  readErrorBodyText,
  readResponseBytes,
  SafeToolError,
  ValidationError,
} from '@amaster.ai/pi-shared';

/**
 * Mem0 provider abstraction for Platform, embedded, and self-hosted REST modes.
 *
 * Uses the `mem0ai` npm SDK which handles:
 * - Platform mode: REST API calls to api.mem0.ai
 * - Embedded mode: vector storage + LLM extraction via configured providers
 * - Self-hosted mode: direct HTTP calls to a separately deployed Mem0 server
 *
 * The embedded mem0 `memory` vector store is itself SQLite-backed. This extension
 * configures it with a file under Pi home by default and lets mem0 own persistence
 * directly.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { resolveHome } from '@amaster.ai/pi-shared/settings';
import { redactMemoryText } from './privacy.js';
import type {
  AddResult,
  Mem0ExtensionConfig,
  Mem0MemoryMode,
  Mem0Mode,
  MemoryItem,
} from './types.js';
import { metadataKeys } from './types.js';

// ---------------------------------------------------------------------------
// Provider Interface
// ---------------------------------------------------------------------------

export type Mem0ScopeOptions = { userId: string; agentId?: string; signal?: AbortSignal };
type Mem0AddOptions = Mem0ScopeOptions & {
  infer?: boolean;
  observedAt?: Date | string;
  timeoutMs?: number;
};
type Mem0SearchOptions = Mem0ScopeOptions & {
  topK?: number;
  threshold?: number;
  showExpired?: boolean;
  runId?: string;
  contains?: string;
  metadata?: Record<string, string>;
};
function searchFilters(opts: Mem0SearchOptions) {
  return {
    ...opts.metadata,
    ...(opts.contains ? { data: { contains: opts.contains } } : {}),
    ...(opts.runId ? { run_id: opts.runId } : {}),
  };
}
type ClaimDeletion = (
  targets: Iterable<string>,
  survivors?: readonly string[],
) => (unconfirmed?: readonly string[]) => void;
const DEDUP_PAGE_SIZE = 200;
const MAX_DEDUP_ITEMS_PER_SCOPE = 10_000;
const MAX_DEDUP_PAGES = MAX_DEDUP_ITEMS_PER_SCOPE / DEDUP_PAGE_SIZE;
const SELF_HOSTED_DEDUP_LIMIT = 1000;

export class UnsupportedObservationDateError extends Error {
  constructor() {
    super(
      'Self-hosted Mem0 observedAt is unsupported. Use Platform or embedded mode for historical dates.',
    );
  }
}

export interface MemoryScan {
  items: MemoryItem[];
  reason?: string;
}

export interface Mem0Provider {
  /** Bounded read for inspection. Never use a partial scan to authorize deletion. */
  scan?(opts: Mem0ScopeOptions): Promise<MemoryScan>;
  getScoped?(id: string, opts: Mem0ScopeOptions): Promise<MemoryItem>;
  history?(id: string, signal?: AbortSignal): Promise<unknown>;
  update?(id: string, content: string, signal?: AbortSignal): Promise<void>;
  /** Shared initialization gate; cancelling a waiter must not cancel this promise. */
  readonly ready?: Promise<void>;
  /** False when historical observation dates cannot be represented by this backend. */
  readonly supportsObservationDates?: boolean;
  /** True only when aborting search stops the underlying request. */
  readonly supportsSearchCancellation?: boolean;
  /** True only when aborting add stops the underlying request. */
  readonly supportsAddCancellation?: boolean;
  add(
    messages: Array<{ role: string; content: string }>,
    opts: Mem0AddOptions,
  ): Promise<AddResult | null>;

  search(query: string, opts: Mem0SearchOptions): Promise<MemoryItem[]>;

  getAll(opts: Mem0ScopeOptions): Promise<MemoryItem[]>;

  /** Enumerate maintenance groups that may be deduplicated independently. */
  getDedupGroups?(opts: Mem0ScopeOptions): Promise<MemoryItem[][]>;

  hasScopedMemory?(id: string, opts: Mem0ScopeOptions): Promise<boolean>;

  /** Keep a batch from relying on an in-flight or unconfirmed deletion. */
  claimDeletion?: ClaimDeletion;
  delete(memoryId: string, opts?: { signal?: AbortSignal }): Promise<void>;
}

// Embedded and self-hosted Mem0 require all configured filters. Only trust
// record-level ownership fields, never user-supplied metadata.
function matchesScope(record: unknown, id: string, scope: Mem0ScopeOptions): boolean {
  const item = record as Record<string, unknown> | null;
  return (
    item?.id === id &&
    item.user_id === scope.userId &&
    (!scope.agentId || item.agent_id === scope.agentId)
  );
}

function verifiedItem(record: unknown, id: string, scope: Mem0ScopeOptions, platform = false) {
  const row = record as Record<string, unknown> | null;
  if (!row || row.id !== id)
    throw new ValidationError('Cannot verify this ID in the configured memory scope.');
  const item = normalizeMemoryItem(row);
  const allowed = platform
    ? item.user_id === scope.userId || (!!scope.agentId && scope.agentId === item.agent_id)
    : matchesScope(row, id, scope);
  if (!allowed || !item.memory)
    throw new ValidationError('Cannot verify this ID in the configured memory scope.');
  return item;
}

interface RecordClient {
  get(id: string): Promise<unknown>;
  history(id: string): Promise<unknown>;
  update(id: string, options: { text: string }): Promise<unknown>;
}

// REST exposes the HTTP status directly. The Platform SDK uses HTTP_<status>.
export function deletionRefused(error: unknown): boolean {
  const failure = error as { status?: number; errorCode?: string } | undefined;
  const status = failure?.status ?? Number(String(failure?.errorCode).replace(/^HTTP_/, ''));
  return status >= 400 && status < 500 && status !== 408;
}

// A provider wrapper alone cannot say whether a DELETE was dispatched.
export function deletionError(operation: string, error: unknown, outcome: string) {
  if (error instanceof ValidationError)
    return new ValidationError(`${error.message} ${outcome}`, error.errorCategory);
  return new SafeToolError(
    operation,
    error instanceof SafeToolError ? error.cause : error,
    outcome,
  );
}

// Both Roam entry points are model-callable. Check the individual record
// without requiring an exhaustive dedup scan.
export async function deleteMemory(
  provider: Mem0Provider,
  id: string,
  signal: AbortSignal | undefined,
  scope?: Mem0ScopeOptions,
) {
  const release = provider.claimDeletion?.([id]);
  let started = false;
  let unconfirmed: string[] | undefined;
  try {
    if (scope) {
      signal?.throwIfAborted();
      const allowed =
        id !== '.' &&
        id !== '..' &&
        (await provider.hasScopedMemory?.(id, { ...scope, ...(signal && { signal }) }));
      signal?.throwIfAborted();
      if (!allowed) {
        throw new ValidationError('Cannot verify this ID in the configured memory scope.');
      }
    }
    started = true;
    await provider.delete(id, signal ? { signal } : {});
  } catch (error) {
    if (!scope) throw error;
    if (started && !deletionRefused(error)) unconfirmed = [id];
    if (signal?.aborted) throw error;
    if (!started) throw deletionError('Mem0 scope check', error, 'Deletion did not start.');
    throw deletionError(
      'Mem0 deletion',
      error,
      unconfirmed
        ? 'The outcome is unknown. Inspect stored memories before retrying.'
        : 'The server refused the deletion.',
    );
  } finally {
    release?.(unconfirmed);
  }
}

export function normalizeMem0Mode(mode: unknown): Mem0Mode {
  if (mode === undefined || mode === null) return 'platform';
  if (mode === 'open-source') return 'embedded';
  if (mode === 'platform' || mode === 'embedded' || mode === 'self-hosted') return mode;
  throw new ValidationError(`Unsupported Mem0 mode: ${String(mode)}`, 'configuration_error');
}

export function normalizeMemoryMode(memoryMode: unknown): Mem0MemoryMode {
  if (memoryMode === undefined || memoryMode === null) return 'hybrid';
  if (memoryMode === 'hybrid' || memoryMode === 'active' || memoryMode === 'passive') {
    return memoryMode;
  }
  throw new ValidationError(
    `Unsupported memory mode: ${String(memoryMode)}`,
    'configuration_error',
  );
}

// ---------------------------------------------------------------------------
// Normalizers
// ---------------------------------------------------------------------------

/**
 * Format an observedAt value as YYYY-MM-DD for mem0's Observation Date field.
 * mem0's extraction prompt grounds relative times ("yesterday", "last week")
 * to this date. When not supplied mem0 falls back to system now — wrong for
 * ingesting historical conversations.
 */
export function formatObservedAt(v: Date | string): string {
  const d = typeof v === 'string' ? new Date(v) : v;
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toISOString().slice(0, 10);
}

/**
 * Rewrite the "## Observation Date" and "## Current Date" sections of mem0's
 * extraction user-prompt to a fixed date. mem0 has no public parameter for
 * this — its own prompt documents an Observation Date it never lets callers
 * set — so OSSProvider.add intercepts the LLM call and runs the prompt through
 * this before forwarding. Exported for unit testing.
 */
export function rewriteObservationDate(content: string, dateStr: string): string {
  let c = content.replace(/## Observation Date\n[^\n]*/, `## Observation Date\n${dateStr}`);
  c = c.replace(/## Current Date\n[^\n]*/, `## Current Date\n${dateStr}`);
  return c;
}

function stringField(value: unknown) {
  return typeof value === 'string' ? value : undefined;
}

function normalizeMemoryItem(raw: Record<string, unknown>): MemoryItem {
  const meta = raw.metadata as Record<string, unknown> | undefined;
  const metadata: Record<string, string> = {};
  for (const key of metadataKeys) {
    // The Platform SDK camel-cases nested response keys as well.
    const value = meta?.[key] ?? meta?.[key.replace(/_id$/, 'Id')];
    if (typeof value === 'string' && value.length <= 256) metadata[key] = redactMemoryText(value);
  }
  return {
    id: String(raw.id ?? raw.memory_id ?? ''),
    memory:
      stringField(
        raw.memory ?? raw.text ?? raw.content ?? (raw.data as { memory?: unknown })?.memory,
      ) ?? '',
    score: typeof raw.score === 'number' ? raw.score : undefined,
    user_id: stringField(raw.user_id ?? raw.userId),
    agent_id: stringField(raw.agent_id ?? raw.agentId),
    run_id: stringField(raw.run_id ?? raw.runId),
    expiration_date: stringField(
      raw.expiration_date ?? raw.expirationDate ?? meta?.expiration_date,
    ),
    ...(Object.keys(metadata).length ? { metadata } : {}),
    created_at: stringField(raw.created_at ?? raw.createdAt),
    updated_at: stringField(raw.updated_at ?? raw.updatedAt),
  };
}

function scopedScan(
  raw: unknown,
  scope: Mem0ScopeOptions,
  limit: number,
  reason: string,
): MemoryScan {
  const rows = Array.isArray(raw) ? raw : (raw as { results?: unknown })?.results;
  if (!Array.isArray(rows) || rows.length > limit)
    throw new ValidationError('Invalid Mem0 list response.');
  const items = rows.map((row) => {
    if (!row || typeof row.id !== 'string' || !matchesScope(row, row.id, scope))
      throw new ValidationError('Cannot verify memory scope.');
    return normalizeMemoryItem(row);
  });
  const response = raw as {
    next?: unknown;
    count?: unknown;
    total?: unknown;
    has_more?: unknown;
    hasMore?: unknown;
  };
  const count = response.count ?? response.total;
  const incomplete =
    response.next ||
    response.has_more ||
    response.hasMore ||
    (count != null && count !== items.length);
  if (incomplete) return { items, reason: 'upstream_partial' };
  return { items, ...(items.length === limit ? { reason } : {}) };
}

function normalizeResults(raw: unknown): MemoryItem[] {
  if (Array.isArray(raw))
    return raw.map((item) => normalizeMemoryItem(item as Record<string, unknown>));
  if (
    raw &&
    typeof raw === 'object' &&
    'results' in raw &&
    Array.isArray((raw as { results: unknown }).results)
  ) {
    return (raw as { results: unknown[] }).results.map((item) =>
      normalizeMemoryItem(item as Record<string, unknown>),
    );
  }
  return [];
}

export async function addUserMemory(provider: Mem0Provider, content: string, opts: Mem0AddOptions) {
  try {
    return getAddResult(await provider.add([{ role: 'user', content }], opts));
  } catch (error) {
    if (opts.signal?.aborted || classifyError(error).errorCategory !== 'timeout') throw error;
    throw new SafeToolError(
      'Mem0 add',
      error instanceof SafeToolError ? error.cause : error,
      'The write outcome is unknown. Inspect stored memories before retrying a write.',
    );
  }
}

/** Preserve queued/unknown outcomes while accepting legacy synchronous result shapes. */
export function getAddResult(raw: unknown): {
  memories: MemoryItem[];
  writeStatus: 'saved' | 'pending' | 'unknown' | 'empty' | 'failed';
  message?: string;
  isError?: boolean;
} {
  const entries = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && 'results' in raw && Array.isArray(raw.results)
      ? raw.results
      : undefined;
  const responses = [raw, ...(entries ?? [])];
  const hasStatus = (status: string) =>
    responses.some((item) => item && typeof item === 'object' && item.status === status);
  if (hasStatus('FAILED')) {
    return {
      memories: [],
      writeStatus: 'failed',
      message: 'Mem0 memory write failed.',
      isError: true,
    };
  }
  if (hasStatus('PENDING')) {
    return {
      memories: [],
      writeStatus: 'pending' as const,
      message:
        'Memory write accepted and processing in the background. Memories may not be searchable yet; do not retry this write.',
    };
  }
  const unknown = {
    memories: [],
    writeStatus: 'unknown' as const,
    message: 'Mem0 returned no extraction result. The write outcome is unknown.',
  };
  if (!entries) return unknown;
  if (entries.length === 0) {
    return {
      memories: [],
      writeStatus: 'empty',
      message: 'No memory was extracted from the provided content.',
    };
  }
  const memories: MemoryItem[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') return unknown;
    const memory = entry.memory ?? entry.data?.memory ?? entry.text ?? entry.content;
    const id = entry.id ?? entry.memory_id;
    if (typeof memory !== 'string' || !memory.trim() || typeof id !== 'string' || !id.trim()) {
      return unknown;
    }
    memories.push(normalizeMemoryItem({ ...entry, memory }));
  }
  return { memories, writeStatus: 'saved' };
}

function cancellationReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Mem0 request cancelled.');
}

/**
 * Stop awaiting SDK promises promptly when Pi cancels the tool call. Platform
 * and direct REST requests also propagate the signal to fetch; the embedded
 * SDK has no AbortSignal hook, so only the caller's wait can be cancelled.
 */
export function waitWithCancellation<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(cancellationReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancellationReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Platform Provider
// ---------------------------------------------------------------------------

interface PlatformClient extends RecordClient {
  telemetryId: string;
  _fetchRawJson(url: string, init: RequestInit): Promise<unknown>;
  add(
    messages: Array<{ role: string; content: string }>,
    opts: Record<string, unknown>,
  ): Promise<unknown>;
  search(query: string, opts: Record<string, unknown>): Promise<unknown>;
  get(id: string): Promise<{ id: string; userId?: string; agentId?: string | null } | null>;
  getAll(opts: Record<string, unknown>): Promise<unknown>;
  delete(memoryId: string): Promise<unknown>;
}

class PlatformProvider implements Mem0Provider {
  readonly supportsSearchCancellation = true;
  readonly supportsAddCancellation = true;
  private client: PlatformClient | undefined;
  private initPromise: Promise<void> | null = null;
  private readonly requestSignal = new AsyncLocalStorage<AbortSignal>();

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl?: string,
  ) {}

  private async ensureClient(): Promise<void> {
    if (this.client) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this._init();
    return this.initPromise;
  }

  private async _init(): Promise<void> {
    const sdk = await import('mem0ai');
    const opts: Record<string, unknown> = { apiKey: this.apiKey };
    if (this.baseUrl) opts.host = this.baseUrl;
    const client = new sdk.MemoryClient(opts as never) as unknown as PlatformClient;
    // mem0ai 3.3.1 buffers the whole body in _fetchRawJson. Keep its request
    // headers, error mapper and outer key conversion, bounding the stream here.
    client._fetchRawJson = async (url, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Token ${this.apiKey}`);
      headers.set('Mem0-User-ID', client.telemetryId);
      const signal = this.requestSignal.getStore() ?? init.signal;
      const response = await fetch(url, { ...init, headers, signal: signal ?? null });
      if (!response.ok) {
        const cause = await readErrorBodyText(response, 4096);
        signal?.throwIfAborted();
        throw sdk.createExceptionFromResponse(response.status, cause ?? '');
      }
      const limit = (init.method ?? 'GET') === 'GET' ? 1024 * 1024 : 16 * 1024 * 1024;
      return JSON.parse(new TextDecoder().decode(await readResponseBytes(response, limit)));
    };
    this.client = client;
  }

  private runWithSignal<T>(
    signal: AbortSignal | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    return signal ? this.requestSignal.run(signal, operation) : operation();
  }

  async add(
    messages: Array<{ role: string; content: string }>,
    opts: Mem0AddOptions,
  ): Promise<AddResult | null> {
    await waitWithCancellation(this.ensureClient(), opts.signal);
    const addOpts: Record<string, unknown> = {
      userId: opts.userId,
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
    };
    if (opts.infer === false) addOpts.infer = false;
    // Platform mem0 exposes a `timestamp` field on add(); the v3 add endpoint
    // only accepts Unix seconds and rejects ISO strings with HTTP 400.
    // (Embedded mode honors observedAt via prompt rewriting instead — see
    // OSSProvider.add.)
    if (opts.observedAt) {
      const d = new Date(opts.observedAt);
      if (!Number.isNaN(d.getTime())) addOpts.timestamp = Math.floor(d.getTime() / 1000);
    }
    const result = await waitWithCancellation(
      this.runWithSignal(opts.signal, () => this.client!.add(messages, addOpts)),
      opts.signal,
    );
    return result as AddResult;
  }

  async search(query: string, opts: Mem0SearchOptions): Promise<MemoryItem[]> {
    await waitWithCancellation(this.ensureClient(), opts.signal);
    const filters = opts.agentId
      ? { OR: [{ user_id: opts.userId }, { agent_id: opts.agentId }] }
      : { user_id: opts.userId };
    const searchOpts: Record<string, unknown> = {
      filters: { ...filters, ...(opts.runId ? { run_id: opts.runId } : {}) },
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
    };
    if (opts.topK) searchOpts.topK = opts.topK;
    if (opts.threshold !== undefined) searchOpts.threshold = opts.threshold;
    if (opts.showExpired) searchOpts.showExpired = true;
    const results = await waitWithCancellation(
      this.runWithSignal(opts.signal, () => this.client!.search(query, searchOpts)),
      opts.signal,
    );
    return normalizeResults(results);
  }

  async getAll(opts: Mem0ScopeOptions): Promise<MemoryItem[]> {
    await waitWithCancellation(this.ensureClient(), opts.signal);
    const filters = opts.agentId
      ? { OR: [{ user_id: opts.userId }, { agent_id: opts.agentId }] }
      : { user_id: opts.userId };
    const results = await waitWithCancellation(
      this.runWithSignal(opts.signal, () =>
        this.client!.getAll({
          filters,
        }),
      ),
      opts.signal,
    );
    return normalizeResults(results);
  }

  async getScoped(id: string, opts: Mem0ScopeOptions) {
    await waitWithCancellation(this.ensureClient(), opts.signal);
    const row = await waitWithCancellation(
      this.runWithSignal(opts.signal, () => this.client!.get(id)),
      opts.signal,
    );
    return verifiedItem(row, id, opts, true);
  }

  history(id: string, signal?: AbortSignal) {
    return waitWithCancellation(
      this.runWithSignal(signal, () => this.client!.history(id)),
      signal,
    );
  }

  async update(id: string, text: string, signal?: AbortSignal) {
    await waitWithCancellation(
      this.runWithSignal(signal, () => this.client!.update(id, { text })),
      signal,
    );
  }

  async scan(opts: Mem0ScopeOptions): Promise<MemoryScan> {
    const filters = opts.agentId
      ? { OR: [{ user_id: opts.userId }, { agent_id: opts.agentId }] }
      : { user_id: opts.userId };
    const items = await this.getAllPages(filters, opts.signal, true);
    if (
      items.some(
        (item) => item.user_id !== opts.userId && (!opts.agentId || item.agent_id !== opts.agentId),
      )
    )
      throw new ValidationError('Cannot verify memory scope.');
    return { items };
  }

  async hasScopedMemory(id: string, opts: Mem0ScopeOptions): Promise<boolean> {
    await waitWithCancellation(this.ensureClient(), opts.signal);
    const item = await waitWithCancellation(
      this.runWithSignal(opts.signal, () => this.client!.get(id)),
      opts.signal,
    );
    // Platform lists the union of the user and agent entities.
    return (
      item?.id === id &&
      (item.userId === opts.userId || (!!opts.agentId && item.agentId === opts.agentId))
    );
  }

  async getDedupGroups(opts: Mem0ScopeOptions): Promise<MemoryItem[][]> {
    const groups = [await this.getAllPages({ user_id: opts.userId }, opts.signal)];
    if (opts.agentId) {
      groups.push(await this.getAllPages({ agent_id: opts.agentId }, opts.signal));
    }
    return groups;
  }

  private async getAllPages(
    filters: Record<string, unknown>,
    signal?: AbortSignal,
    inspect = false,
  ): Promise<MemoryItem[]> {
    await waitWithCancellation(this.ensureClient(), signal);
    const memories: MemoryItem[] = [];
    let expectedCount: number | undefined;
    for (let page = 1; ; page++) {
      const result = await waitWithCancellation(
        this.runWithSignal(signal, () =>
          this.client!.getAll({
            filters,
            page,
            pageSize: DEDUP_PAGE_SIZE,
            ...(inspect ? { showExpired: true } : {}),
          }),
        ),
        signal,
      );
      const count = result && typeof result === 'object' && 'count' in result ? result.count : null;
      if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
        throw new Error('Mem0 dedup pagination returned an invalid count.');
      }
      if (count > MAX_DEDUP_ITEMS_PER_SCOPE) {
        throw new Error(`Mem0 dedup scope exceeds ${MAX_DEDUP_ITEMS_PER_SCOPE} memories.`);
      }
      if (expectedCount !== undefined && count !== expectedCount) {
        throw new Error('Mem0 dedup pagination count changed between pages.');
      }
      expectedCount = count;
      if (
        inspect &&
        (!result ||
          typeof result !== 'object' ||
          !('results' in result) ||
          !Array.isArray(result.results) ||
          result.results.length > DEDUP_PAGE_SIZE)
      )
        throw new ValidationError('Invalid Platform page.');
      const pageMemories = normalizeResults(result);
      memories.push(...pageMemories);
      if (memories.length > MAX_DEDUP_ITEMS_PER_SCOPE) {
        throw new Error(`Mem0 dedup scope exceeds ${MAX_DEDUP_ITEMS_PER_SCOPE} memories.`);
      }
      const hasNext = Boolean(
        result && typeof result === 'object' && 'next' in result && result.next,
      );
      if (!hasNext) {
        if (expectedCount !== undefined && memories.length !== expectedCount) {
          throw new Error('Mem0 dedup pagination count does not match the returned memories.');
        }
        break;
      }
      if (pageMemories.length === 0) {
        throw new Error('Mem0 dedup pagination returned an empty page with a next link.');
      }
      if (page >= MAX_DEDUP_PAGES) {
        throw new Error(`Mem0 dedup pagination exceeds ${MAX_DEDUP_PAGES} pages.`);
      }
    }
    return memories;
  }

  async delete(memoryId: string, opts?: { signal?: AbortSignal }): Promise<void> {
    await waitWithCancellation(this.ensureClient(), opts?.signal);
    await waitWithCancellation(
      this.runWithSignal(opts?.signal, () => this.client!.delete(memoryId)),
      opts?.signal,
    );
  }
}

// Self-Hosted Provider
// ---------------------------------------------------------------------------

class SelfHostedProvider implements Mem0Provider {
  readonly supportsObservationDates = false;
  readonly supportsSearchCancellation = true;
  readonly supportsAddCancellation = true;
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly apiKey?: string,
    private readonly requestTimeoutMs = 30_000,
  ) {
    if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
      throw new ValidationError(
        'Self-hosted requestTimeoutMs must be a positive number.',
        'configuration_error',
      );
    }
    const url = URL.parse(baseUrl);
    if (url?.protocol !== 'http:' && url?.protocol !== 'https:') {
      throw new ValidationError(
        'Self-hosted mode requires an HTTP(S) baseUrl.',
        'configuration_error',
      );
    }
    this.baseUrl = url.toString().replace(/\/$/, '');
  }

  private async request(
    path: string,
    init: RequestInit,
    callerSignal?: AbortSignal,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<unknown> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers['X-API-Key'] = this.apiKey;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers,
        signal: signal ?? null,
      });
    } catch (error) {
      if (callerSignal?.aborted) {
        throw callerSignal.reason instanceof Error
          ? callerSignal.reason
          : new Error('Mem0 request cancelled.');
      }
      if (timeoutSignal.aborted) throw new DOMException('Mem0 request timed out.', 'TimeoutError');
      throw new SafeToolError(
        'Mem0 request',
        error,
        'Check connectivity and inspect stored memories before retrying a write.',
      );
    }
    if (!response.ok) {
      const bodyText = await readErrorBodyText(response, 4096);
      throw Object.assign(
        new Error(
          bodyText
            ? `Mem0 request failed (${response.status}): ${bodyText}`
            : `Mem0 request failed (${response.status}).`,
        ),
        {
          status: response.status,
        },
      );
    }
    try {
      if (init.method === 'GET' && path.startsWith('/memories/')) {
        return JSON.parse(new TextDecoder().decode(await readResponseBytes(response, 1024 * 1024)));
      }
      return JSON.parse(
        new TextDecoder().decode(await readResponseBytes(response, 16 * 1024 * 1024)),
      );
    } catch (error) {
      if (callerSignal?.aborted) throw cancellationReason(callerSignal);
      if (timeoutSignal.aborted) throw new DOMException('Mem0 request timed out.', 'TimeoutError');
      if (error instanceof SyntaxError)
        throw new ValidationError(
          'Mem0 returned invalid JSON. Inspect stored memories before retrying a write.',
          'invalid_response',
        );
      throw new SafeToolError(
        'Read Mem0 response',
        error,
        'The response could not be read. Inspect stored memories before retrying a write.',
      );
    }
  }

  async add(
    messages: Array<{ role: string; content: string }>,
    opts: Mem0AddOptions,
  ): Promise<AddResult | null> {
    if (opts.observedAt !== undefined) throw new UnsupportedObservationDateError();
    return (await this.request(
      '/memories',
      {
        method: 'POST',
        body: JSON.stringify({
          messages,
          user_id: opts.userId,
          ...(opts.agentId ? { agent_id: opts.agentId } : {}),
          ...(opts.infer === undefined ? {} : { infer: opts.infer }),
        }),
      },
      opts.signal,
      opts.timeoutMs,
    )) as AddResult;
  }

  async search(query: string, opts: Mem0SearchOptions): Promise<MemoryItem[]> {
    const result = await this.request(
      '/search',
      {
        method: 'POST',
        body: JSON.stringify({
          query,
          ...(opts.threshold !== undefined ? { threshold: opts.threshold } : {}),
          ...(opts.showExpired ? { show_expired: true } : {}),
          filters: {
            ...searchFilters(opts),
            user_id: opts.userId,
            ...(opts.agentId ? { agent_id: opts.agentId } : {}),
          },
          ...(opts.topK === undefined ? {} : { top_k: opts.topK }),
        }),
      },
      opts.signal,
    );
    return normalizeResults(result);
  }

  async getAll(opts: Mem0ScopeOptions): Promise<MemoryItem[]> {
    const params = new URLSearchParams({ user_id: opts.userId });
    if (opts.agentId) params.set('agent_id', opts.agentId);
    const result = await this.request(`/memories?${params}`, { method: 'GET' }, opts.signal);
    return normalizeResults(result);
  }

  async getScoped(id: string, opts: Mem0ScopeOptions) {
    const row = await this.request(
      `/memories/${encodeURIComponent(id)}`,
      { method: 'GET' },
      opts.signal,
    );
    return verifiedItem(row, id, opts);
  }

  history(id: string, signal?: AbortSignal) {
    return this.request(`/memories/${encodeURIComponent(id)}/history`, { method: 'GET' }, signal);
  }

  async update(id: string, text: string, signal?: AbortSignal) {
    await this.request(
      `/memories/${encodeURIComponent(id)}`,
      { method: 'PUT', body: JSON.stringify({ text }) },
      signal,
    );
  }

  async scan(opts: Mem0ScopeOptions): Promise<MemoryScan> {
    const params = new URLSearchParams({ user_id: opts.userId });
    if (opts.agentId) params.set('agent_id', opts.agentId);
    params.set('top_k', String(SELF_HOSTED_DEDUP_LIMIT));
    // Include expired rows in the scan so SDK expiry filtering cannot hide a full page.
    params.set('show_expired', 'true');
    const result = await this.request(`/memories?${params}`, { method: 'GET' }, opts.signal);
    return scopedScan(result, opts, SELF_HOSTED_DEDUP_LIMIT, 'self_hosted_list_limit');
  }

  async hasScopedMemory(id: string, opts: Mem0ScopeOptions): Promise<boolean> {
    const item = await this.request(
      `/memories/${encodeURIComponent(id)}`,
      { method: 'GET' },
      opts.signal,
    );
    return matchesScope(item, id, opts);
  }

  async getDedupGroups(opts: Mem0ScopeOptions): Promise<MemoryItem[][]> {
    const params = new URLSearchParams({ user_id: opts.userId });
    if (opts.agentId) params.set('agent_id', opts.agentId);
    params.set('top_k', String(SELF_HOSTED_DEDUP_LIMIT));
    const result = await this.request(`/memories?${params}`, { method: 'GET' }, opts.signal);
    const memories = normalizeResults(result);
    if (memories.length >= SELF_HOSTED_DEDUP_LIMIT) {
      throw new Error(
        `Mem0 self-hosted dedup scope may exceed ${SELF_HOSTED_DEDUP_LIMIT - 1} memories.`,
      );
    }
    return [memories];
  }

  async delete(memoryId: string, opts?: { signal?: AbortSignal }): Promise<void> {
    await this.request(
      `/memories/${encodeURIComponent(memoryId)}`,
      { method: 'DELETE' },
      opts?.signal,
    );
  }
}

// Embedded Provider
// ---------------------------------------------------------------------------

/** Optional key resolver — pulls API keys from pi's model registry. */
export type KeyResolver = (provider: string) => Promise<string | undefined>;

/** Resolved provider info from the model registry. */
export interface ResolvedProviderInfo {
  apiKey?: string;
  baseUrl?: string;
  /** API type from model registry, e.g. "openai-completions", "anthropic-messages" */
  api?: string;
}

/** Full provider resolver — returns key, baseUrl, and api type from the model registry. */
export type ProviderResolver = (
  provider: string,
  role: 'llm' | 'embedder',
) => Promise<ResolvedProviderInfo | undefined>;

/**
 * Maps a pi model registry `api` field to a mem0-compatible provider name.
 * mem0ai supports: openai, ollama, lmstudio, google/gemini, azure_openai, langchain (embedder)
 *                  openai, anthropic, groq, ollama, lmstudio, google/gemini, azure_openai, mistral, deepseek, langchain (llm)
 */
export function mapApiToMem0Provider(api: string | undefined, fallback: string): string {
  if (!api) return fallback;
  if (api.startsWith('openai')) return 'openai';
  if (api.startsWith('anthropic')) return 'anthropic';
  if (api.startsWith('azure')) return 'azure_openai';
  if (api.startsWith('google') || api.startsWith('gemini')) return 'gemini';
  return fallback;
}

export function embeddedProviderNames(oss: Mem0ExtensionConfig['oss']) {
  return {
    embedder: oss?.embedder?.provider || 'openai',
    llm: oss?.llm?.provider || (oss?.llm ? 'openai' : 'deepseek'),
  };
}

class OSSProvider implements Mem0Provider {
  declare claimDeletion?: ClaimDeletion;
  private readonly pendingReads = new Set<string>();
  private memory: unknown;
  private initializing: Promise<void>;
  private retryAt = Infinity;
  private retryDelay = 1000;

  // Only a new caller can trigger a retry. Never replay a user operation.
  get ready(): Promise<void> {
    if (Date.now() >= this.retryAt) this.initializing = this.initialize();
    return this.initializing;
  }
  /**
   * mem0's Memory instance shares one LLM object across all add() calls. To
   * honor observedAt we temporarily wrap `llm.generateResponse` (see add), and
   * that wrapper is global state on the instance — so concurrent add()s would
   * stomp each other's date. This mutex serializes the wrap/call/restore
   * window.
   *
   * ponytail: global mutex around the ~3-10s window that includes mem0's LLM
   * call. Callers expecting true concurrency across users will see add()s
   * serialize when observedAt is passed. Acceptable — the alternative is one
   * Memory instance per userId (heavy init).
   */
  private addMutex: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly ossConfig: Mem0ExtensionConfig['oss'] | undefined,
    private readonly resolveKey?: KeyResolver,
    private readonly resolveProvider?: ProviderResolver,
  ) {
    this.initializing = this.initialize();
  }

  private initialize() {
    this.retryAt = Infinity;
    const attempt = this.warmup();
    void attempt.catch(() => {
      this.retryAt = Date.now() + this.retryDelay;
      this.retryDelay = Math.min(30000, this.retryDelay * 2);
      console.error('[pi-memory-mem0] embedded initialization failed');
    });
    return attempt;
  }

  private async warmup() {
    // Reuse the SDK's own initialization retry and its existing database handles.
    if (!this.memory) this.memory = await this._init();
    const memory = this.memory as {
      getAll(opts: { filters: { user_id: string } }): Promise<unknown>;
    };
    await memory.getAll({ filters: { user_id: '__warmup__' } });
  }

  private async _buildConfig(): Promise<Record<string, unknown>> {
    const config: Record<string, unknown> = {};

    const names = embeddedProviderNames(this.ossConfig);
    const llm = this.ossConfig?.llm;
    let embedderProvider = names.embedder;
    const embedderCfg: Record<string, unknown> = {
      model: 'text-embedding-3-small',
      ...(this.ossConfig?.embedder?.config ?? {}),
    };

    let llmProvider = names.llm;
    const llmCfg: Record<string, unknown> = {
      ...(llmProvider === 'deepseek'
        ? { model: 'deepseek-flash', extraBody: { thinking: { type: 'disabled' } } }
        : llmProvider === 'openai'
          ? { model: 'gpt-6-luna' }
          : {}),
      ...llm?.config,
    };

    // Resolve provider info (apiKey + baseUrl + api) from pi model registry
    if (this.resolveProvider) {
      if (!embedderCfg.apiKey && !embedderCfg.api_key) {
        const info = await this.resolveProvider(embedderProvider, 'embedder');
        if (info) {
          if (info.apiKey) embedderCfg.apiKey = info.apiKey;
          if (info.baseUrl) embedderCfg.baseURL = info.baseUrl;
          embedderProvider = mapApiToMem0Provider(info.api, embedderProvider);
        }
      }
      if (!llmCfg.apiKey && !llmCfg.api_key) {
        const info = await this.resolveProvider(llmProvider, 'llm');
        if (info) {
          if (info.apiKey) llmCfg.apiKey = info.apiKey;
          if (info.baseUrl) llmCfg.baseURL = info.baseUrl;
          // Keep the DeepSeek SDK's endpoint and DEEPSEEK_API_KEY fallback.
          if (llmProvider !== 'deepseek') {
            llmProvider = mapApiToMem0Provider(info.api, llmProvider);
          }
        }
      }
    } else if (this.resolveKey) {
      // Legacy fallback: only resolve API keys
      if (!embedderCfg.apiKey && !embedderCfg.api_key) {
        const key = await this.resolveKey(embedderProvider);
        if (key) embedderCfg.apiKey = key;
      }
      if (!llmCfg.apiKey && !llmCfg.api_key) {
        const key = await this.resolveKey(llmProvider);
        if (key) llmCfg.apiKey = key;
      }
    }

    if (llmProvider === 'deepseek' && !llmCfg.apiKey) {
      // An explicit empty key prevents Mem0's config merge from substituting OPENAI_API_KEY.
      llmCfg.apiKey = llmCfg.api_key ?? process.env.DEEPSEEK_API_KEY ?? '';
    }
    config.embedder = { provider: embedderProvider, config: embedderCfg };
    config.llm = { provider: llmProvider, config: llmCfg };

    if (this.ossConfig?.customInstructions) {
      config.customInstructions = this.ossConfig.customInstructions;
    }

    const defaultVectorConfig = {
      collectionName: 'pi_mem0',
      dbPath: join(resolveHome(), 'memories', 'mem0-vectors.db'),
    };
    if (this.ossConfig?.vectorStore?.provider.toLowerCase() === 'memory') {
      config.vectorStore = {
        provider: this.ossConfig.vectorStore.provider,
        config: {
          ...defaultVectorConfig,
          ...(this.ossConfig.vectorStore.config ?? {}),
        },
      };
    } else if (this.ossConfig?.vectorStore) {
      config.vectorStore = this.ossConfig.vectorStore;
    } else {
      config.vectorStore = {
        provider: 'memory',
        config: defaultVectorConfig,
      };
    }

    if (this.ossConfig?.historyStore) {
      config.historyStore = this.ossConfig.historyStore;
    } else {
      config.historyStore = {
        provider: 'sqlite',
        config: {
          historyDbPath:
            this.ossConfig?.historyDbPath ?? join(resolveHome(), 'memories', 'mem0-history.db'),
        },
      };
    }

    if (this.ossConfig?.historyDbPath) {
      config.historyDbPath = this.ossConfig.historyDbPath;
    }

    if (this.ossConfig?.disableHistory) {
      config.disableHistory = true;
    }

    return config;
  }

  private async _init(): Promise<unknown> {
    const mod = await import('mem0ai/oss');
    // biome-ignore lint/suspicious/noExplicitAny: mem0ai/oss lacks type definitions
    const Memory = (mod as any).Memory ?? (mod as any).default;

    // Detect broken better-sqlite3 (Node version mismatch) — disable history if so
    let sqliteOk = true;
    if (!this.ossConfig?.disableHistory) {
      try {
        const req = createRequire(import.meta.url);
        const mem0OssPath = req.resolve('mem0ai/oss');
        const reqFromMem0 = createRequire(mem0OssPath);
        const BS3 = reqFromMem0('better-sqlite3');
        const testDb = new BS3(':memory:');
        testDb.close();
      } catch {
        sqliteOk = false;
      }
    }

    const builtConfig = await this._buildConfig();
    if (!sqliteOk) builtConfig.disableHistory = true;

    // biome-ignore lint/suspicious/noExplicitAny: mem0ai/oss lacks type definitions
    let mem: any;
    try {
      mem = new Memory(builtConfig);
    } catch (err) {
      if (sqliteOk && !this.ossConfig?.disableHistory) {
        builtConfig.disableHistory = true;
        mem = new Memory(builtConfig);
      } else {
        throw err;
      }
    }

    const { config: llmConfig } = builtConfig.llm as { config: { extraBody?: unknown } };
    const { extraBody } = llmConfig;
    if (
      extraBody !== undefined &&
      Object.hasOwn(mod, 'OpenAILLM') &&
      mem.llm instanceof mod.OpenAILLM &&
      !('extraBody' in mem.llm)
    ) {
      // Published mem0ai 3.3.1 lacks the workspace patch. Remove once upstream forwards extraBody.
      if (!extraBody || typeof extraBody !== 'object' || Array.isArray(extraBody)) {
        throw new ValidationError('Mem0 LLM extraBody must be an object.', 'configuration_error');
      }
      const reserved = ['model', 'messages', 'tools', 'tool_choice', 'response_format', 'stream'];
      if (reserved.some((key) => Object.hasOwn(extraBody, key))) {
        throw new ValidationError(
          'Mem0 LLM extraBody contains a reserved field.',
          'configuration_error',
        );
      }
      const completions = mem.llm.openai.chat.completions;
      const create = completions.create.bind(completions);
      completions.create = (body: Record<string, unknown>, ...options: unknown[]) =>
        create({ ...extraBody, ...body }, ...options);
    }

    return mem;
  }

  async add(
    messages: Array<{ role: string; content: string }>,
    opts: Mem0AddOptions,
  ): Promise<AddResult | null> {
    await waitWithCancellation(this.ready, opts.signal);
    const addOpts: Record<string, unknown> = {
      userId: opts.userId,
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
    };
    if (opts.infer === false) addOpts.infer = false;

    // Serialize add() when observedAt is used. mem0 never exposes the
    // observationDate parameter its own prompt documents — so we intercept
    // `this.llm.generateResponse` and rewrite the "## Observation Date" line
    // in the user prompt from today to the caller-supplied date. Parallel
    // adds would stomp the wrapper, so we mutex.
    const gate = this.addMutex;
    let release: (v: unknown) => void = () => {};
    this.addMutex = new Promise((res) => {
      release = res;
    });
    let operation: Promise<AddResult> | undefined;
    let restoreLlm: (() => void) | undefined;
    try {
      await waitWithCancellation(gate, opts.signal);
      // biome-ignore lint/suspicious/noExplicitAny: mem0ai/oss lacks type definitions
      const mem = this.memory as any;
      if (opts.observedAt) {
        const dateStr = formatObservedAt(opts.observedAt);
        const llm = mem.llm;
        const originalGenerate = llm.generateResponse.bind(llm);
        llm.generateResponse = async (
          msgs: Array<{ role: string; content: string }>,
          ...rest: unknown[]
        ) => {
          const patched = msgs.map((m) =>
            m.role === 'user' && typeof m.content === 'string'
              ? { ...m, content: rewriteObservationDate(m.content, dateStr) }
              : m,
          );
          return originalGenerate(patched, ...rest);
        };
        restoreLlm = () => {
          llm.generateResponse = originalGenerate;
        };
      }
      operation = Promise.resolve(mem.add(messages, addOpts)).finally(() => restoreLlm?.());
      void operation.then(
        () => release(undefined),
        () => release(undefined),
      );
      return await waitWithCancellation(operation, opts.signal);
    } finally {
      if (!operation) {
        restoreLlm?.();
        void gate.then(
          () => release(undefined),
          () => release(undefined),
        );
      }
    }
  }

  async search(query: string, opts: Mem0SearchOptions): Promise<MemoryItem[]> {
    await waitWithCancellation(this.ready, opts.signal);
    const searchOpts: Record<string, unknown> = {
      filters: {
        ...searchFilters(opts),
        user_id: opts.userId,
        ...(opts.agentId ? { agent_id: opts.agentId } : {}),
      },
    };
    if (opts.topK) searchOpts.topK = opts.topK;
    if (opts.threshold !== undefined) searchOpts.threshold = opts.threshold;
    if (opts.showExpired) searchOpts.showExpired = true;
    const results = await waitWithCancellation(
      // biome-ignore lint/suspicious/noExplicitAny: mem0ai/oss lacks type definitions
      (this.memory as any).search(query, searchOpts),
      opts.signal,
    );
    return normalizeResults(results);
  }

  async getAll(opts: Mem0ScopeOptions): Promise<MemoryItem[]> {
    await waitWithCancellation(this.ready, opts.signal);
    const results = await waitWithCancellation(
      // biome-ignore lint/suspicious/noExplicitAny: mem0ai/oss lacks type definitions
      (this.memory as any).getAll({
        filters: {
          user_id: opts.userId,
          ...(opts.agentId ? { agent_id: opts.agentId } : {}),
        },
      }),
      opts.signal,
    );
    return normalizeResults(results);
  }

  // The embedded SDK cannot cancel reads. Never reuse a stale lookup for
  // authorization or start an identical read while a cancelled one is active.
  private async readOnce(
    key: string,
    signal: AbortSignal | undefined,
    read: () => Promise<unknown>,
  ) {
    await waitWithCancellation(this.ready, signal);
    signal?.throwIfAborted();
    if (this.pendingReads.has(key))
      throw new ValidationError('A Mem0 read for this resource is still running.');
    this.pendingReads.add(key);
    const operation = Promise.resolve()
      .then(() => {
        signal?.throwIfAborted();
        return read();
      })
      .finally(() => this.pendingReads.delete(key));
    return waitWithCancellation(operation, signal);
  }

  private readRecord(id: string, signal?: AbortSignal) {
    return this.readOnce(`get:${id}`, signal, () => (this.memory as RecordClient).get(id));
  }

  async getScoped(id: string, opts: Mem0ScopeOptions) {
    const row = await this.readRecord(id, opts.signal);
    return verifiedItem(row, id, opts);
  }

  history(id: string, signal?: AbortSignal) {
    return this.readOnce(`history:${id}`, signal, () => (this.memory as RecordClient).history(id));
  }

  private readonly updating = new Set<string>();
  async update(id: string, text: string, signal?: AbortSignal) {
    if (this.updating.has(id))
      throw new ValidationError('An update for this memory is still running.');
    this.updating.add(id);
    const promise = Promise.resolve()
      .then(() => {
        signal?.throwIfAborted();
        return (this.memory as RecordClient).update(id, { text });
      })
      .finally(() => this.updating.delete(id));
    // The caller may stop waiting but must retain the cleanup lock until settlement.
    await promise;
  }

  async scan(opts: Mem0ScopeOptions): Promise<MemoryScan> {
    const limit = MAX_DEDUP_ITEMS_PER_SCOPE + 1;
    const response = await this.readOnce('scan', opts.signal, () => {
      const sdk = this.memory as { getAll(options: Record<string, unknown>): Promise<unknown> };
      return sdk.getAll({
        filters: { user_id: opts.userId, ...(opts.agentId ? { agent_id: opts.agentId } : {}) },
        topK: limit,
        showExpired: true,
      });
    });
    const result = scopedScan(response, opts, limit, 'embedded_scan_limit');
    if (result.items.length === limit) result.items.pop();
    if (
      this.ossConfig?.vectorStore &&
      this.ossConfig.vectorStore.provider.toLowerCase() !== 'memory'
    )
      result.reason ??= 'unverified_store_limit';
    return result;
  }

  async hasScopedMemory(id: string, opts: Mem0ScopeOptions): Promise<boolean> {
    const item = await this.readRecord(id, opts.signal);
    opts.signal?.throwIfAborted();
    return matchesScope(item, id, opts);
  }

  async getDedupGroups(opts: Mem0ScopeOptions): Promise<MemoryItem[][]> {
    await waitWithCancellation(this.ready, opts.signal);
    const results = await waitWithCancellation(
      // biome-ignore lint/suspicious/noExplicitAny: mem0ai/oss lacks type definitions
      (this.memory as any).getAll({
        filters: {
          user_id: opts.userId,
          ...(opts.agentId ? { agent_id: opts.agentId } : {}),
        },
        topK: MAX_DEDUP_ITEMS_PER_SCOPE + 1,
      }),
      opts.signal,
    );
    const memories = normalizeResults(results);
    if (memories.length > MAX_DEDUP_ITEMS_PER_SCOPE) {
      throw new Error(`Mem0 dedup scope exceeds ${MAX_DEDUP_ITEMS_PER_SCOPE} memories.`);
    }
    return [memories];
  }

  async delete(memoryId: string, opts?: { signal?: AbortSignal }): Promise<void> {
    const signal = opts?.signal;
    await waitWithCancellation(this.ready, signal);
    signal?.throwIfAborted();
    // Work cancels the caller's wait independently. Keep the guard until the SDK settles.
    const memory = this.memory as { delete(id: string): Promise<unknown> };
    await waitWithCancellation(memory.delete(memoryId), this.claimDeletion ? undefined : signal);
    signal?.throwIfAborted();
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface CreateProviderOptions {
  config: Mem0ExtensionConfig;
  /** Resolve API key from pi model registry by provider name. @deprecated Use resolveProvider instead. */
  resolveKey?: KeyResolver;
  /** Full provider resolver — returns key, baseUrl, and api type from the model registry. */
  resolveProvider?: ProviderResolver;
}

export async function createMem0Provider(opts: CreateProviderOptions): Promise<Mem0Provider> {
  const { config, resolveKey, resolveProvider } = opts;
  const mode = normalizeMem0Mode(config.mode);

  if (mode === 'embedded') {
    const useRegistry = config.useRegistryKeys !== false;
    const provider = new OSSProvider(
      config.oss,
      useRegistry ? resolveKey : undefined,
      useRegistry ? resolveProvider : undefined,
    );
    return provider;
  }

  if (mode === 'self-hosted') {
    if (!config.baseUrl?.trim())
      throw new ValidationError('Self-hosted mode requires baseUrl.', 'configuration_error');
    return new SelfHostedProvider(
      config.baseUrl.trim(),
      config.apiKey?.trim() || undefined,
      config.requestTimeoutMs,
    );
  }

  if (!config.apiKey?.trim()) {
    throw new ValidationError('Platform mode requires apiKey.', 'configuration_error');
  }
  return new PlatformProvider(config.apiKey.trim(), config.baseUrl?.trim());
}
