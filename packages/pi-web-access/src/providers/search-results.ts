import { domainToASCII } from 'node:url';
import { ValidationError } from '@amaster.ai/pi-shared';
import type { SearchParams, SearchResult } from './base.js';

export function normalizeHost(value: string): string {
  const input = value.trim();
  if (/[/?#\\%\s]/.test(input)) return '';
  const host = domainToASCII(input).replace(/^\.|\.$/g, '');
  if (
    host.length > 253 ||
    !host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    return '';
  return host;
}

function normalizeDomains(values: string[] = []): string[] {
  return values.map((value) => {
    const domain = normalizeHost(value);
    if (!domain) {
      throw new ValidationError('Expected a hostname in includeDomains or excludeDomains.');
    }
    return domain;
  });
}

// Preserve the original count for APIs that reject invalid or fractional requests.
export function normalizeSearch(params: SearchParams, cap: number) {
  const max = params.maxResults ?? 5;
  return {
    ...params,
    includeDomains: normalizeDomains(params.includeDomains),
    excludeDomains: normalizeDomains(params.excludeDomains),
    limit: Math.min(cap, Number.isFinite(max) ? Math.max(1, Math.trunc(max)) : 5),
  };
}

export type NormalizedSearch = ReturnType<typeof normalizeSearch>;

export function searchTimeWindow(range: NonNullable<SearchParams['timeRange']>) {
  const now = Date.now();
  const days = { day: 1, week: 7, month: 30, year: 365 }[range];
  return {
    start: new Date(now - days * 86_400_000).toISOString().slice(0, 10),
    end: new Date(now).toISOString().slice(0, 10),
  };
}

function belongsTo(host: string, domains: string[]): boolean {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

// Fields from provider payloads are checked once, as they enter the public response.
interface Source {
  url: unknown;
  title?: unknown;
  content?: unknown;
  score?: unknown;
  // Only for opaque redirects. An empty host means unknown.
  redirectHost?: string;
}

export interface SearchPage {
  query?: string;
  answer?: string | undefined;
  results: Source[];
}

export function selectSources(
  rows: Source[],
  {
    includeDomains = [],
    excludeDomains = [],
    limit,
  }: Pick<SearchParams, 'includeDomains' | 'excludeDomains'> & { limit: number },
): SearchResult[] {
  const results: SearchResult[] = [];
  let usable = false;
  for (const row of rows) {
    if (typeof row?.url !== 'string' || !/^https?:\/\//i.test(row.url) || /[\r\n]/.test(row.url))
      continue;
    // Leave room for the answer, query and snippet in the 16 KiB tool output.
    if (row.url.length > 8192 || Buffer.byteLength(JSON.stringify(row.url)) > 8192) continue;
    const parsed = URL.parse(row.url);
    if (!parsed) continue;
    usable = true;
    if (includeDomains.length || excludeDomains.length) {
      // URL.parse already validates and canonicalizes bracketed IPv6 literals.
      const host =
        row.redirectHost ??
        (parsed.hostname.startsWith('[') ? parsed.hostname : normalizeHost(parsed.hostname));
      if (!host || belongsTo(host, excludeDomains)) continue;
      if (includeDomains.length && !belongsTo(host, includeDomains)) continue;
    }
    results.push({
      title: typeof row.title === 'string' && row.title ? row.title : row.url,
      url: row.url,
      content: typeof row.content === 'string' ? row.content : '',
      ...(typeof row.score === 'number' && Number.isFinite(row.score) ? { score: row.score } : {}),
    });
    if (results.length === limit) break;
  }
  if (rows.length && !usable) {
    throw new ValidationError('Search returned results without a usable link.', 'invalid_response');
  }
  return results;
}

// Image and X searches have an internal cap, unlike the user-requested web search limit.
export function cappedSources(rows: Source[], limit: number) {
  const results = selectSources(rows, { limit: limit + 1 });
  if (results.length <= limit) return { results };
  results.pop();
  return { results, truncated: true };
}

export function mapSources(
  value: unknown,
  project: (row: Record<string, unknown>) => Source,
): Source[] {
  if (!Array.isArray(value))
    throw new ValidationError(
      'Search returned results in an unexpected shape.',
      'invalid_response',
    );
  return value.map((row) =>
    row && typeof row === 'object' && !Array.isArray(row) ? project(row) : { url: undefined },
  );
}

export function snippetResults(rows: unknown): Source[] {
  return mapSources(rows, (row) => ({ url: row.url, title: row.title, content: row.snippet }));
}
