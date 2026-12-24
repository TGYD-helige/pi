import { ValidationError } from '@amaster.ai/pi-shared';
import { providerDefaults } from '../config.js';
import type { FetchResponse, ResolvedProvider } from './base.js';
import { BaseProvider, searchMessages } from './base.js';
import { providerError, providerTimeoutMs, records, requestJson, v1ToolUrl } from './http.js';
import {
  type NormalizedSearch,
  type SearchPage,
  searchTimeWindow,
  snippetResults,
} from './search-results.js';

const MAX_TOOL_ROUNDS = 8;
const MAX_TOOL_CALLS_PER_ROUND = 4;
const MAX_BILLABLE_FORMULA_CALLS = 16;
const MAX_FORMULA_OUTPUT_BYTES = 256 * 1024;
const MAX_ACCUMULATED_OUTPUT_BYTES = 1024 * 1024;
const MAX_PROMPT_BYTES = 1024 * 1024;
const MAX_FORMULA_ARGUMENT_BYTES = 64 * 1024;
const MAX_TOTAL_ELAPSED_MS = 2 * 60_000;
const WEB_SEARCH_FORMULA = 'moonshot/web-search:latest';

interface KimiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string;
  reasoning_content?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

interface KimiResponse {
  choices: Array<{ finish_reason: string; message: KimiMessage }>;
}

interface KimiTool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

interface FormulaFiberResponse {
  status: string;
  context?: {
    output?: string;
    encrypted_output?: string;
  };
}

// Validate the entire batch before starting any billable Formula calls.
function encodeCalls(calls: NonNullable<KimiMessage['tool_calls']>, tools: KimiTool[]) {
  if (!calls.length)
    throw new ValidationError('Kimi returned an empty tool batch.', 'invalid_response');
  return calls.map((call) => {
    if (
      call.type !== 'function' ||
      typeof call.id !== 'string' ||
      !call.id ||
      typeof call.function?.arguments !== 'string' ||
      !tools.some((tool) => tool.function.name === call.function.name)
    ) {
      throw new ValidationError('Kimi API returned an invalid tool call.', 'invalid_response');
    }
    const body = JSON.stringify(call.function);
    if (Buffer.byteLength(body) > MAX_FORMULA_ARGUMENT_BYTES) {
      throw new Error('Kimi Formula web search exceeded the prompt-size budget');
    }
    return { id: call.id, body };
  });
}

export class KimiProvider extends BaseProvider {
  readonly id = 'kimi' as const;
  protected override readonly resultCap = 20;

  protected override async runSearch(
    params: NormalizedSearch,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const mode = provider.searchMode ?? 'basic';
    if (mode === 'formula') return this.formulaSearch(params.query, provider, signal);
    if (mode !== 'basic' && mode !== 'pro') {
      throw new ValidationError(
        'Kimi searchMode must be basic, pro or formula.',
        'configuration_error',
      );
    }
    if (!params.query.trim()) throw new ValidationError('Kimi requires a nonempty query.');
    const body: Record<string, unknown> = {
      text_query: params.query,
      limit: params.limit,
      timeout_seconds: Math.min(60, Math.max(1, Math.ceil(providerTimeoutMs(provider) / 1000))),
    };
    if (mode === 'basic') {
      body.include_content = false;
    } else {
      const sites = [...new Set(params.includeDomains)];
      if (sites.length && sites.length <= 5) body.sites = sites;
      if (params.timeRange) body.time_window = searchTimeWindow(params.timeRange);
    }
    const data = await requestJson<{
      search_results: Array<{
        title: string;
        url: string;
        snippet: string;
        chunks?: Array<{ text: string; score: number }>;
      }>;
    }>(provider, signal, {
      name: 'Kimi',
      url: v1ToolUrl(provider.baseUrl, mode === 'pro' ? 'search_pro' : 'search'),
      body,
    });
    if (mode === 'basic') return { results: snippetResults(data.search_results) };
    return {
      results: records(data.search_results).map(({ title, url, snippet, chunks = [] }) => {
        const parts = records(chunks);
        if (parts.some((part) => typeof part.text !== 'string' || !Number.isFinite(part.score))) {
          throw new ValidationError('Kimi returned an invalid search chunk.', 'invalid_response');
        }
        return {
          title,
          url,
          content:
            parts
              .map((part) => part.text)
              .join('\n\n')
              .trim() || snippet,
          score: parts[0]?.score,
        };
      }),
    };
  }

  override async fetch(
    url: string,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<FetchResponse> {
    const page = await requestJson(provider, signal, {
      name: 'Kimi Fetch',
      url: v1ToolUrl(provider.baseUrl, 'fetch'),
      body: { url },
    });
    if (typeof page.markdown !== 'string' || !page.markdown.trim()) {
      throw new ValidationError('Kimi returned no Markdown content.', 'invalid_response');
    }
    return {
      url,
      title: typeof page.title === 'string' && page.title ? page.title : url,
      content: page.markdown,
    };
  }

  private async formulaSearch(
    query: string,
    provider: ResolvedProvider,
    signal?: AbortSignal,
  ): Promise<SearchPage> {
    const messages: KimiMessage[] = searchMessages(query);

    const deadline = Date.now() + MAX_TOTAL_ELAPSED_MS;
    const tools = await this.loadTools(provider, deadline, signal);
    let totalToolCalls = 0;
    let accumulatedOutputBytes = 0;
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const response = await this.callApi(messages, tools, provider, deadline, signal);
      const choice = records(response.choices)[0];
      if (!choice?.message)
        throw new ValidationError('Kimi API returned an invalid message.', 'invalid_response');

      const toolCalls = records(choice.message.tool_calls ?? []);
      if (choice.finish_reason !== 'tool_calls') {
        if (typeof choice.message.content !== 'string')
          throw new ValidationError('Kimi API returned an invalid answer.', 'invalid_response');
        return {
          answer: choice.message.content,
          results: [],
        };
      }
      if (
        toolCalls.length > MAX_TOOL_CALLS_PER_ROUND ||
        totalToolCalls + toolCalls.length > MAX_BILLABLE_FORMULA_CALLS
      ) {
        throw new Error('Kimi Formula web search exceeded the tool-call budget and billing limit');
      }
      const batch = encodeCalls(toolCalls, tools);
      totalToolCalls += batch.length;
      messages.push(choice.message);
      for (const call of batch) {
        const fiber = await this.executeFormula(call.body, provider, deadline, signal);
        const content = fiber.context?.output || fiber.context?.encrypted_output;
        if (typeof content !== 'string' || !content)
          throw new ValidationError(
            'Kimi Formula web search returned no output',
            'invalid_response',
          );
        const contentBytes = Buffer.byteLength(content);
        accumulatedOutputBytes += contentBytes;
        if (
          contentBytes > MAX_FORMULA_OUTPUT_BYTES ||
          accumulatedOutputBytes > MAX_ACCUMULATED_OUTPUT_BYTES
        ) {
          throw new Error('Kimi Formula web search exceeded the output-size budget');
        }
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content,
        });
      }
    }
    throw new Error(`Kimi Formula web search exceeded ${MAX_TOOL_ROUNDS} tool rounds`);
  }

  private async callApi(
    messages: KimiMessage[],
    tools: KimiTool[],
    provider: ResolvedProvider,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<KimiResponse> {
    const url = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const body = {
      model: provider.model ?? providerDefaults.kimi.model,
      messages,
      tools,
    };

    const encodedBody = JSON.stringify(body);
    if (Buffer.byteLength(encodedBody) > MAX_PROMPT_BYTES) {
      throw new Error('Kimi Formula web search exceeded the prompt-size budget');
    }
    return requestJson<KimiResponse>(provider, signal, {
      name: 'Kimi',
      url,
      body: encodedBody,
      deadline,
    });
  }

  private async loadTools(
    provider: ResolvedProvider,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<KimiTool[]> {
    const baseUrl = provider.baseUrl.replace(/\/$/, '');
    const data = await requestJson<{ tools: KimiTool[] }>(provider, signal, {
      name: 'Kimi',
      url: `${baseUrl}/formulas/${WEB_SEARCH_FORMULA}/tools`,
      deadline,
    });
    if (!Array.isArray(data.tools) || data.tools.length === 0 || data.tools.length > 8) {
      throw new Error('Kimi Formula web search returned no tools');
    }
    if (
      data.tools.some(
        (tool) => tool?.type !== 'function' || typeof tool.function?.name !== 'string',
      )
    ) {
      throw new ValidationError(
        'Kimi Formula web search returned invalid tools.',
        'invalid_response',
      );
    }
    return data.tools;
  }

  private async executeFormula(
    encodedBody: string,
    provider: ResolvedProvider,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<FormulaFiberResponse> {
    const baseUrl = provider.baseUrl.replace(/\/$/, '');
    const fiber = await requestJson<FormulaFiberResponse>(provider, signal, {
      name: 'Kimi',
      url: `${baseUrl}/formulas/${WEB_SEARCH_FORMULA}/fibers`,
      body: encodedBody,
      deadline,
    });
    if (fiber.status !== 'succeeded')
      throw providerError('Kimi', 'Kimi Formula web search failed', fiber.context);
    return fiber;
  }
}
