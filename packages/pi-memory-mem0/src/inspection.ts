import { boundStructuredContent, ValidationError } from '@amaster.ai/pi-shared';
import { Type } from 'typebox';
import { groupByText } from './dedup.js';
import { safeMemoryField } from './privacy.js';
import type { MemoryScan } from './provider.js';
import { type MemoryItem, metadataKeys } from './types.js';

export const inspectionParameters = {
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 100, description: 'Page size or search top K.' }),
  ),
  offset: Type.Optional(
    Type.Integer({
      minimum: 0,
      description: 'Resume a list, duplicates or history page at nextOffset.',
    }),
  ),
  contains: Type.Optional(
    Type.String({ description: 'Literal, case-sensitive memory substring.' }),
  ),
  metadata: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description: 'Exact string matches on category, issue_id, project_id or source.',
    }),
  ),
  run_id: Type.Optional(Type.String()),
  created_after: Type.Optional(
    Type.String({ description: 'Inclusive ISO creation time for list/stats/duplicates.' }),
  ),
  created_before: Type.Optional(
    Type.String({ description: 'Exclusive ISO creation time for list/stats/duplicates.' }),
  ),
  show_expired: Type.Optional(
    Type.Boolean({ description: 'Include expired entries. Defaults to false.' }),
  ),
  threshold: Type.Optional(
    Type.Number({ minimum: 0, maximum: 1, description: 'Minimum similarity for search.' }),
  ),
};
type Params = Record<string, unknown>;

const pagination = ['limit', 'offset'];
const match = ['contains', 'run_id', 'metadata', 'show_expired'];
const scanOptions = [...pagination, ...match, 'created_after', 'created_before'];
const allowed: Record<string, string[]> = {
  list: scanOptions,
  get_all: scanOptions,
  duplicates: scanOptions,
  stats: [...match, 'created_after', 'created_before'],
  search: ['query', 'threshold', 'limit', ...match],
  get: ['memory_id'],
  update: ['memory_id', 'content'],
  history: ['memory_id', ...pagination],
};

export function validateInput(params: Params) {
  const action = String(params.action);
  if (!Object.hasOwn(allowed, action)) return;
  const fields = allowed[action]!;
  if (Object.keys(params).some((k) => k !== 'action' && !fields.includes(k)))
    throw new ValidationError(`Unsupported arguments for ${action}. Allowed: ${fields.join(', ')}`);
  for (const k of ['content', 'query', 'memory_id']) {
    if (params[k] !== undefined && typeof params[k] !== 'string')
      throw new ValidationError(`${k} must be text.`);
  }
  if (action === 'history') options(params);
}
export function options(params: Params) {
  const {
    offset = 0,
    limit = 20,
    contains,
    run_id,
    metadata = {},
    show_expired = false,
    threshold,
  } = params;
  if (
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    typeof show_expired !== 'boolean' ||
    (threshold !== undefined &&
      (typeof threshold !== 'number' ||
        !Number.isFinite(threshold) ||
        threshold < 0 ||
        threshold > 1))
  )
    throw new ValidationError(
      'Expected offset >= 0, limit 1–100, boolean show_expired and threshold 0–1.',
    );
  if (
    !metadata ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata) ||
    Object.entries(metadata).some(
      ([k, v]) =>
        !metadataKeys.includes(k) || typeof v !== 'string' || !v || v.length > 256 || v === '*',
    )
  )
    throw new ValidationError(
      'Use exact string filters on category, issue_id, project_id or source.',
    );
  for (const value of [contains, run_id]) {
    if (
      value !== undefined &&
      (typeof value !== 'string' || !value.trim() || value.length > 512 || value === '*')
    )
      throw new ValidationError('Invalid contains or run_id.');
  }
  const date = (key: string, fallback: number) => {
    const value = params[key];
    if (value === undefined) return fallback;
    if (
      typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}(?:T.+(?:Z|[+-]\d{2}:\d{2}))?$/.test(value) ||
      !Number.isFinite(Date.parse(value)) ||
      new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)
    )
      throw new ValidationError('Invalid creation date.');
    return Date.parse(value);
  };
  const start = date('created_after', -Infinity),
    end = date('created_before', Infinity);
  if (start >= end) throw new ValidationError('Invalid creation interval.');
  return {
    offset,
    limit,
    contains: contains as string | undefined,
    run_id: run_id as string | undefined,
    metadata: metadata as Record<string, string>,
    show_expired,
    threshold,
    start,
    end,
  };
}

export function publicItem(e: MemoryItem) {
  return {
    id: e.id,
    memory: safeMemoryField(e.memory),
    score: e.score,
    created_at: e.created_at && safeMemoryField(e.created_at),
    updated_at: e.updated_at && safeMemoryField(e.updated_at),
    run_id: e.run_id && safeMemoryField(e.run_id),
    agent_id: e.agent_id && safeMemoryField(e.agent_id),
    expiration_date: e.expiration_date && safeMemoryField(e.expiration_date),
    metadata:
      e.metadata &&
      Object.fromEntries(Object.entries(e.metadata).map(([k, v]) => [k, safeMemoryField(v)])),
  };
}

// Advance only by whole records that fit the structured output budget.
export function page<T extends { id: string }>(
  entries: T[],
  offset: number,
  limit: number,
  summary: object,
  transform: (item: T) => object = (item) => item,
) {
  const candidates = entries.slice(offset, offset + limit).map(transform);
  // Reserve enough bytes for the final offset (including a four-byte null).
  const data = boundStructuredContent({
    ...summary,
    memories: candidates,
    returnedCount: candidates.length,
    nextOffset: Math.max(1000, entries.length),
  });
  if (!Array.isArray(data.memories) || (!data.memories.length && candidates.length))
    throw new ValidationError('Page exceeds output limit.');
  const count = data.memories.length;
  const nextOffset = offset + count < entries.length ? offset + count : null;
  const header = { ...summary, returnedCount: count, nextOffset, truncated: data.truncated };
  // Serialize each record once. The 12 KiB envelope plus at most 100 labels
  // and one scan notice stays below the 16 KiB, 200-line text budget.
  const lines = data.memories.map((row) => `[UNTRUSTED MEMORY DATA] ${JSON.stringify(row)}`);
  return {
    text: [JSON.stringify(header), ...lines].join('\n'),
    data: { ...header, memories: data.memories },
  };
}

export function matchesFilters(filters: ReturnType<typeof options>) {
  const today = new Date().toISOString().slice(0, 10);
  return (item: MemoryItem) => {
    if (
      filters.threshold !== undefined &&
      item.score !== undefined &&
      item.score < filters.threshold
    )
      return false;
    if (!filters.show_expired && item.expiration_date && item.expiration_date < today) return false;
    if (filters.contains && !item.memory.includes(filters.contains)) return false;
    if (filters.run_id && item.run_id !== filters.run_id) return false;
    if (filters.start !== -Infinity || filters.end !== Infinity) {
      const date = Date.parse(item.created_at ?? '');
      if (!(date >= filters.start && date < filters.end)) return false;
    }
    return Object.entries(filters.metadata).every(([k, v]) => item.metadata?.[k] === v);
  };
}

export function inspect(action: string, scan: MemoryScan, filters: ReturnType<typeof options>) {
  const matches = matchesFilters(filters);
  const ids = new Set<string>();
  const filtered = scan.items.filter((item) => {
    if (!item.id || item.id.length > 512 || ids.has(item.id) || !item.memory.trim())
      throw new ValidationError('Invalid or repeated memory in scan.');
    ids.add(item.id);
    return matches(item);
  });
  const summary = {
    scanned: scan.items.length,
    complete: !scan.reason,
    reason: scan.reason,
    total: scan.reason ? null : filtered.length,
    matched: filtered.length,
  };
  const prefix = scan.reason ? 'Scan incomplete. ' : '';
  if (action === 'stats') {
    const dates = filtered
      .flatMap((e) =>
        e.created_at && Number.isFinite(Date.parse(e.created_at)) ? [e.created_at] : [],
      )
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    const data = {
      ...summary,
      oldest: dates[0] ?? null,
      newest: dates.at(-1) ?? null,
      withExpiration: filtered.filter((e) => e.expiration_date).length,
      withRunId: filtered.filter((e) => e.run_id).length,
      withAgentId: filtered.filter((e) => e.agent_id).length,
    };
    return { text: prefix + JSON.stringify(data), data };
  }
  filtered.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (action === 'duplicates') {
    const groups = [...groupByText(filtered).values()].filter((g) => g.length > 1);
    const members = groups.flatMap((g, i) =>
      g.map((item) => ({ id: item.id, item, group: i + 1, groupSize: g.length })),
    );
    const result = page(
      members,
      filters.offset,
      filters.limit,
      { ...summary, groups: groups.length, duplicatesFound: members.length - groups.length },
      ({ item, group, groupSize }) => ({ ...publicItem(item), group, groupSize }),
    );
    return { ...result, text: prefix + result.text };
  }
  const result = page(filtered, filters.offset, filters.limit, summary, publicItem);
  return { ...result, text: prefix + result.text };
}

export function historyPage(raw: unknown, id: string, params: Params) {
  const { offset, limit } = options(params);
  if (!Array.isArray(raw) || raw.length > 10000)
    throw new ValidationError('Invalid or oversized history response.');
  const data = page(raw, offset, limit, { total: raw.length }, (entry: Record<string, unknown>) => {
    const ref = entry?.memory_id ?? entry?.memoryId;
    if (!entry || (ref !== undefined && ref !== id))
      throw new ValidationError('Unexpected memory history entry.');
    const text = (value: unknown) => (typeof value === 'string' ? safeMemoryField(value) : null);
    return {
      id: String(entry.id ?? id),
      event: text(entry.event ?? entry.action),
      created_at: text(entry.created_at ?? entry.createdAt),
      updated_at: text(entry.updated_at ?? entry.updatedAt),
      old_memory: text(
        entry.old_memory ?? entry.oldMemory ?? entry.previous_value ?? entry.previousValue,
      ),
      new_memory: text(entry.new_memory ?? entry.newMemory ?? entry.new_value ?? entry.newValue),
    };
  });
  const { memories, ...summary } = data.data;
  return { text: data.text, data: { ...summary, history: memories } };
}
