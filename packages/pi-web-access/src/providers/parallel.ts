import { createRequire } from 'node:module';
import { ValidationError } from '@amaster.ai/pi-shared';
import type { ResolvedProvider } from './base.js';
import { BaseProvider, timeoutSignal } from './base.js';
import {
  isRecord,
  parseJson,
  providerError,
  providerTimeoutMs,
  readProviderText,
  requestProvider,
} from './http.js';
import { mapSources, type NormalizedSearch, type SearchPage } from './search-results.js';

const version = (createRequire(import.meta.url)('../../package.json') as { version: string })
  .version;
const forbiddenHeaders = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'api-key',
  'x-api-key',
  'x-access-token',
  'x-auth-token',
  'x-parallel-api-key',
]);

interface RpcResponse {
  id?: number;
  result?: unknown;
  error?: { message?: string };
}

function parseMessage(text: string): RpcResponse {
  const value = parseJson(text);
  if (!isRecord(value))
    throw new ValidationError('Parallel returned an invalid MCP response.', 'invalid_response');
  return value;
}

export class ParallelProvider extends BaseProvider {
  readonly id = 'parallel' as const;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const requestSignal = timeoutSignal(providerTimeoutMs(provider), signal);
    const headers = new Headers({
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'User-Agent': `pi/${version}`,
    });
    for (const [name, value] of Object.entries(provider.headers ?? {})) {
      if (!forbiddenHeaders.has(name.toLowerCase())) headers.set(name, value);
    }
    let sessionId: string | undefined;
    let nextId = 1;
    const request = async (
      method: string,
      parameters?: unknown,
      notification = false,
    ): Promise<Record<string, unknown>> => {
      const body: Record<string, unknown> = { jsonrpc: '2.0', method };
      if (!notification) body.id = nextId++;
      if (parameters !== undefined) body.params = parameters;
      const currentHeaders = new Headers(headers);
      if (sessionId) currentHeaders.set('Mcp-Session-Id', sessionId);
      const response = await requestProvider('Parallel MCP', provider.baseUrl, {
        method: 'POST',
        headers: currentHeaders,
        body: JSON.stringify(body),
        signal: requestSignal,
      });
      if (!sessionId) sessionId = response.headers.get('Mcp-Session-Id') ?? undefined;
      if (notification && response.status === 202) {
        await response.body?.cancel().catch(() => undefined);
        requestSignal.throwIfAborted();
        return {};
      }
      const text = await readProviderText(response, 'Parallel MCP', requestSignal);
      if (notification && !text.trim()) return {};
      const messages = response.headers.get('content-type')?.includes('text/event-stream')
        ? text
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => parseMessage(line.slice(5).trim()))
        : [parseMessage(text)];
      const message = messages.find((item) => item.id === body.id);
      if (message?.error)
        throw providerError('Parallel MCP', 'Parallel MCP returned an error.', message.error);
      if (!isRecord(message?.result))
        throw new ValidationError('Parallel returned an invalid MCP result.', 'invalid_response');
      return message.result;
    };
    try {
      await request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'pi', version },
      });
      await request('notifications/initialized', undefined, true);
      const listed = await request('tools/list');
      if (!Array.isArray(listed.tools) || !listed.tools.some((tool) => tool?.name === 'web_search'))
        throw new Error('Parallel MCP web_search tool is unavailable.');
      const called = await request('tools/call', {
        name: 'web_search',
        arguments: { objective: params.query, search_queries: [params.query] },
      });
      const text = Array.isArray(called.content)
        ? called.content.find((item) => typeof item?.text === 'string')?.text
        : undefined;
      if (called.isError) throw providerError('Parallel MCP', 'Parallel MCP search failed.', text);
      const structured = called.structuredContent ?? (text && parseJson(text));
      const results = mapSources(isRecord(structured) ? structured.results : undefined, (row) => ({
        title: row.title,
        url: row.url,
        content: Array.isArray(row.excerpts)
          ? row.excerpts.filter((s) => typeof s === 'string').join('\n')
          : '',
      }));
      return { results };
    } finally {
      if (sessionId) {
        const cleanupHeaders = new Headers(headers);
        cleanupHeaders.set('Mcp-Session-Id', sessionId);
        await requestProvider('Parallel MCP', provider.baseUrl, {
          method: 'DELETE',
          headers: cleanupHeaders,
          signal: requestSignal,
        })
          .then((response) => response.body?.cancel())
          .catch(() => undefined);
      }
    }
  }
}
