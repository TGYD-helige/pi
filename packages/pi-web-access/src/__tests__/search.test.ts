import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { search } from '../search.js';
import type { WebToolSettings } from '../types.js';

const mockFetch = vi.fn();

vi.stubGlobal('fetch', mockFetch);

const KIMI_FORMULA_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web for information',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
  },
];

function okJson(body: unknown) {
  return Response.json(body);
}

function kimiToolCalls(
  toolCalls: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>,
  message: Record<string, unknown> = {},
) {
  return okJson({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: { role: 'assistant', ...message, tool_calls: toolCalls },
      },
    ],
  });
}

function kimiAnswer(content: string) {
  return okJson({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
  });
}

describe('search', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    mockFetch.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it('uses search.provider tavily', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'tavily' },
      providers: { tavily: { apiKey: 'tavily-key' } },
    };
    mockFetch.mockResolvedValueOnce(
      Response.json({
        query: 'test query',
        answer: 'test answer',
        results: [
          { title: 'Result 1', url: 'https://example.com', content: 'content 1', score: 0.9 },
        ],
      }),
    );

    const result = await search({ query: 'test query' }, settings);

    expect(result.provider).toBe('tavily');
    expect(result.query).toBe('test query');
    expect(result.answer).toBe('test answer');
    expect(result.results).toHaveLength(1);

    const [url, opts] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://api.tavily.com/search');
    expect(opts.headers.Authorization).toBe('Bearer tavily-key');
  });

  it('uses search.provider kimi through the Formula web search tool', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'kimi' },
      providers: { kimi: { apiKey: 'kimi-key' } },
    };
    mockFetch
      .mockResolvedValueOnce(okJson({ tools: KIMI_FORMULA_TOOLS }))
      .mockResolvedValueOnce(
        kimiToolCalls([
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"test"}' },
          },
        ]),
      )
      .mockResolvedValueOnce(
        okJson({
          status: 'succeeded',
          context: { output: '', encrypted_output: 'encrypted search result' },
        }),
      )
      .mockResolvedValueOnce(kimiAnswer('Kimi answer'));

    const result = await search({ query: 'test' }, settings);

    expect(result.provider).toBe('kimi');
    expect(result.answer).toBe('Kimi answer');
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      'https://api.moonshot.cn/v1/formulas/moonshot/web-search:latest/tools',
      'https://api.moonshot.cn/v1/chat/completions',
      'https://api.moonshot.cn/v1/formulas/moonshot/web-search:latest/fibers',
      'https://api.moonshot.cn/v1/chat/completions',
    ]);

    const firstChatBody = JSON.parse(mockFetch.mock.calls[1]![1].body);
    expect(firstChatBody.model).toBe('kimi-k3');
    expect(firstChatBody.tools).toEqual(KIMI_FORMULA_TOOLS);
    expect(firstChatBody).not.toHaveProperty('thinking');

    const fiberBody = JSON.parse(mockFetch.mock.calls[2]![1].body);
    expect(fiberBody).toEqual({ name: 'web_search', arguments: '{"query":"test"}' });

    const finalChatBody = JSON.parse(mockFetch.mock.calls[3]![1].body);
    expect(finalChatBody.messages.at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      content: 'encrypted search result',
    });
  });

  it('handles every Formula tool call across multiple rounds', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'kimi' },
      providers: { kimi: { apiKey: 'kimi-key' } },
    };
    mockFetch
      .mockResolvedValueOnce(okJson({ tools: KIMI_FORMULA_TOOLS }))
      .mockResolvedValueOnce(
        kimiToolCalls(
          [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'web_search', arguments: '{"query":"one"}' },
            },
            {
              id: 'call_2',
              type: 'function',
              function: { name: 'web_search', arguments: '{"query":"two"}' },
            },
          ],
          { content: '', reasoning_content: 'search twice' },
        ),
      )
      .mockResolvedValueOnce(okJson({ status: 'succeeded', context: { output: 'result one' } }))
      .mockResolvedValueOnce(
        okJson({
          status: 'succeeded',
          context: { encrypted_output: 'result two' },
        }),
      )
      .mockResolvedValueOnce(
        kimiToolCalls([
          {
            id: 'call_3',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"three"}' },
          },
        ]),
      )
      .mockResolvedValueOnce(okJson({ status: 'succeeded', context: { output: 'result three' } }))
      .mockResolvedValueOnce(kimiAnswer('Combined answer'));

    const result = await search({ query: 'test' }, settings);

    expect(result.answer).toBe('Combined answer');
    const secondChatBody = JSON.parse(mockFetch.mock.calls[4]![1].body);
    expect(secondChatBody.messages.slice(-3)).toEqual([
      expect.objectContaining({ role: 'assistant', reasoning_content: 'search twice' }),
      { role: 'tool', tool_call_id: 'call_1', content: 'result one' },
      { role: 'tool', tool_call_id: 'call_2', content: 'result two' },
    ]);
  });

  it('rejects a provider response that exceeds the Formula call budget', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'kimi' },
      providers: { kimi: { apiKey: 'kimi-key' } },
    };
    const calls = Array.from({ length: 5 }, (_, index) => ({
      id: `call_${index}`,
      type: 'function' as const,
      function: { name: 'web_search', arguments: `{"query":"${index}"}` },
    }));
    mockFetch
      .mockResolvedValueOnce(okJson({ tools: KIMI_FORMULA_TOOLS }))
      .mockResolvedValueOnce(kimiToolCalls(calls));

    await expect(search({ query: 'test' }, settings)).rejects.toThrow(/tool-call budget/i);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('checks every Kimi argument budget before executing the first request in a batch', async () => {
    const calls = ['{}', 'x'.repeat(65537)].map((args, i) => ({
      type: 'function' as const,
      id: String(i),
      function: { name: 'web_search', arguments: args },
    }));
    mockFetch
      .mockResolvedValueOnce(okJson({ tools: KIMI_FORMULA_TOOLS }))
      .mockResolvedValueOnce(kimiToolCalls(calls));
    await expect(
      search(
        { query: 'pi' },
        { search: { provider: 'kimi' }, providers: { kimi: { apiKey: 'fixture' } } },
      ),
    ).rejects.toThrow(/prompt-size budget/);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('rejects accumulated Formula context that exceeds the prompt-size budget', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'kimi' },
      providers: { kimi: { apiKey: 'kimi-key' } },
    };
    mockFetch.mockResolvedValueOnce(okJson({ tools: KIMI_FORMULA_TOOLS }));

    await expect(search({ query: 'x'.repeat(1024 * 1024) }, settings)).rejects.toThrow(
      /prompt-size budget/i,
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('applies the configured Kimi timeout per request through the final answer', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const responses = [
      okJson({ tools: KIMI_FORMULA_TOOLS }),
      kimiToolCalls([
        { id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{}' } },
      ]),
      okJson({ status: 'succeeded', context: { encrypted_output: 'result' } }),
      kimiAnswer('Kimi answer'),
    ];
    mockFetch.mockImplementation(async () => {
      now += 20_000;
      return responses.shift();
    });
    await expect(
      search(
        { query: 'Pi' },
        {
          timeoutMs: 60_000,
          search: { provider: 'kimi' },
          providers: { kimi: { apiKey: 'fixture' } },
        },
      ),
    ).resolves.toMatchObject({ answer: 'Kimi answer' });
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('stops before another request after the total elapsed-time budget', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'kimi' },
      providers: { kimi: { apiKey: 'kimi-key' } },
    };
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(121_001);
    mockFetch.mockResolvedValueOnce(okJson({ tools: KIMI_FORMULA_TOOLS }));
    try {
      await expect(search({ query: 'test' }, settings)).rejects.toThrow(/elapsed-time budget/i);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it('rejects an unsuccessful Formula web search', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'kimi' },
      providers: { kimi: { apiKey: 'kimi-key' } },
    };
    mockFetch
      .mockResolvedValueOnce(okJson({ tools: KIMI_FORMULA_TOOLS }))
      .mockResolvedValueOnce(
        kimiToolCalls([
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"test"}' },
          },
        ]),
      )
      .mockResolvedValueOnce(okJson({ status: 'failed', context: { error: 'internal details' } }));

    await expect(search({ query: 'test' }, settings)).rejects.toThrow(
      'Kimi Formula web search failed',
    );
  });

  it('rejects an empty Formula tool declaration', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'kimi' },
      providers: { kimi: { apiKey: 'kimi-key' } },
    };
    mockFetch.mockResolvedValueOnce(okJson({ tools: [] }));

    await expect(search({ query: 'test' }, settings)).rejects.toThrow(
      'Kimi Formula web search returned no tools',
    );
  });

  it('rejects a successful Formula web search without output', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'kimi' },
      providers: { kimi: { apiKey: 'kimi-key' } },
    };
    mockFetch
      .mockResolvedValueOnce(okJson({ tools: KIMI_FORMULA_TOOLS }))
      .mockResolvedValueOnce(
        kimiToolCalls([
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"test"}' },
          },
        ]),
      )
      .mockResolvedValueOnce(okJson({ status: 'succeeded', context: {} }));

    await expect(search({ query: 'test' }, settings)).rejects.toThrow(
      'Kimi Formula web search returned no output',
    );
  });

  it('stops after eight Formula tool rounds', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'kimi' },
      providers: { kimi: { apiKey: 'kimi-key' } },
    };
    mockFetch.mockResolvedValueOnce(okJson({ tools: KIMI_FORMULA_TOOLS }));
    for (let round = 0; round < 8; round++) {
      mockFetch
        .mockResolvedValueOnce(
          kimiToolCalls([
            {
              id: `call_${round}`,
              type: 'function',
              function: { name: 'web_search', arguments: '{"query":"test"}' },
            },
          ]),
        )
        .mockResolvedValueOnce(okJson({ status: 'succeeded', context: { output: 'result' } }));
    }

    await expect(search({ query: 'test' }, settings)).rejects.toThrow(
      'Kimi Formula web search exceeded 8 tool rounds',
    );
  });

  it.each([
    { choices: [{}] },
    { choices: [{ message: { content: {} } }] },
    {
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            tool_calls: [
              { id: 'one', type: 'function', function: { name: 'web_search', arguments: '{}' } },
              {},
            ],
          },
        },
      ],
    },
  ])('rejects malformed Kimi messages before further billable requests (case %#)', async (body) => {
    mockFetch
      .mockResolvedValueOnce(okJson({ tools: KIMI_FORMULA_TOOLS }))
      .mockResolvedValueOnce(okJson(body));
    await expect(
      search(
        { query: 'pi' },
        { search: { provider: 'kimi' }, providers: { kimi: { apiKey: 'fixture' } } },
      ),
    ).rejects.toMatchObject({ errorCategory: 'invalid_response' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('uses search.provider mimo and extracts annotations', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'mimo' },
      providers: { mimo: { apiKey: 'mimo-key' } },
    };
    mockFetch.mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: 'Mimo answer',
              role: 'assistant',
              annotations: [
                {
                  type: 'url_citation',
                  url: 'https://example.com',
                  title: 'Example',
                  summary: 'summary',
                },
              ],
            },
          },
        ],
      }),
    );

    const result = await search({ query: 'test' }, settings);

    expect(result.provider).toBe('mimo');
    expect(result.answer).toBe('Mimo answer');
    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.url).toBe('https://example.com');
  });

  it('uses search.provider openai with Responses API web search', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'openai' },
      providers: { openai: { apiKey: 'openai-key' } },
    };
    mockFetch.mockResolvedValueOnce(
      Response.json({
        output: [
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: 'OpenAI answer',
                annotations: [
                  { type: 'url_citation', url: 'https://example.com', title: 'Example' },
                ],
              },
            ],
          },
        ],
      }),
    );

    const result = await search({ query: 'test query' }, settings);

    expect(result).toEqual({
      provider: 'openai',
      query: 'test query',
      answer: 'OpenAI answer',
      results: [{ title: 'Example', url: 'https://example.com', content: '' }],
    });
    const [url, options] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(options.headers.Authorization).toBe('Bearer openai-key');
    expect(JSON.parse(options.body)).toEqual(
      expect.objectContaining({
        model: 'gpt-5.5',
        tools: [{ type: 'web_search' }],
      }),
    );
  });

  it('extracts openai sources from web_search_call actions when no message is returned', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const settings: WebToolSettings = {
      search: { provider: 'openai' },
      providers: { openai: { apiKey: 'openai-key' } },
    };
    mockFetch.mockResolvedValueOnce(
      Response.json({
        status: 'completed',
        output: [
          { type: 'reasoning' },
          {
            type: 'web_search_call',
            status: 'completed',
            action: { type: 'search', queries: ['q1'] },
          },
          {
            type: 'web_search_call',
            status: 'completed',
            action: { type: 'open_page', url: 'https://example.com/page#ws_call_id=call_01_abc' },
          },
          {
            type: 'web_search_call',
            status: 'completed',
            action: { type: 'open_page', url: 'https://example.com/page#ws_call_id=call_02_def' },
          },
          {
            type: 'web_search_call',
            status: 'failed',
            action: { type: 'open_page', url: 'https://other.example.org/#ws_call_id=call_03_g' },
          },
        ],
      }),
    );

    const result = await search({ query: 'obscure research query' }, settings);

    expect(result.provider).toBe('openai');
    expect(result.answer).toBeUndefined();
    // deduped, fragment stripped, failed open_page excluded
    expect(result.results).toEqual([
      { title: 'https://example.com/page', url: 'https://example.com/page', content: '' },
    ]);
    expect(consoleError).toHaveBeenCalledOnce();
  });

  it('prefers annotation titles when deduping sources across items', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'openai' },
      providers: { openai: { apiKey: 'openai-key' } },
    };
    // Realistic ordering: web_search_call items precede the message item.
    mockFetch.mockResolvedValueOnce(
      Response.json({
        status: 'completed',
        output: [
          {
            type: 'web_search_call',
            action: { type: 'open_page', url: 'https://example.com/a#ws_call_id=call_01_x' },
          },
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: 'answer',
                annotations: [{ type: 'url_citation', url: 'https://example.com/a', title: 'A' }],
              },
            ],
          },
        ],
      }),
    );

    const result = await search({ query: 'test' }, settings);

    expect(result.answer).toBe('answer');
    expect(result.results).toEqual([{ title: 'A', url: 'https://example.com/a', content: '' }]);
  });

  it('throws when openai response status is failed', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const settings: WebToolSettings = {
      search: { provider: 'openai' },
      providers: { openai: { apiKey: 'openai-key' } },
    };
    mockFetch.mockResolvedValueOnce(
      Response.json({
        status: 'failed',
        error: { message: 'internal error' },
        output: [],
      }),
    );

    await expect(search({ query: 'test' }, settings)).rejects.toThrow(
      'OpenAI API response failed.',
    );
    expect(consoleError).toHaveBeenCalledWith('[pi-web-access] OpenAI response failed');
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('internal error');
  });

  it.each([
    'incomplete',
    'completed',
  ])('does not log raw %s response diagnostics', async (status) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockFetch.mockResolvedValueOnce(
      Response.json({
        status,
        incomplete_details: { reason: 'Bearer private-token' },
        output: [{ type: 'private-token' }],
      }),
    );
    try {
      await search(
        { query: 'test' },
        { search: { provider: 'openai' }, providers: { openai: { apiKey: 'fixture' } } },
      ).catch(() => {});
      expect(log).toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain('private-token');
    } finally {
      log.mockRestore();
    }
  });

  it('throws when openai response is incomplete with no message', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const settings: WebToolSettings = {
      search: { provider: 'openai' },
      providers: { openai: { apiKey: 'openai-key' } },
    };
    mockFetch.mockResolvedValueOnce(
      Response.json({
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'reasoning' }],
      }),
    );

    await expect(search({ query: 'test' }, settings)).rejects.toThrow(
      'OpenAI API response did not produce an answer (status: incomplete).',
    );
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('max_output_tokens'));
  });

  it('caps extracted sources at maxResults', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const settings: WebToolSettings = {
      search: { provider: 'openai' },
      providers: { openai: { apiKey: 'openai-key' } },
    };
    mockFetch.mockResolvedValueOnce(
      Response.json({
        status: 'completed',
        output: [
          {
            type: 'web_search_call',
            status: 'completed',
            action: { type: 'open_page', url: 'https://a.example/#ws_call_id=c1' },
          },
          {
            type: 'web_search_call',
            status: 'completed',
            action: { type: 'open_page', url: 'https://b.example/#ws_call_id=c2' },
          },
        ],
      }),
    );

    const result = await search({ query: 'test', maxResults: 1 }, settings);

    expect(result.results).toEqual([
      { title: 'https://a.example/', url: 'https://a.example/', content: '' },
    ]);
  });

  it('uses search.provider zai', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'zai' },
      providers: { zai: { apiKey: 'zai-key' } },
    };
    mockFetch.mockResolvedValueOnce(
      Response.json({
        id: 'task-1',
        created: 1700000000,
        search_result: [
          { title: 'Z Result', content: 'z content', link: 'https://z.example.com', refer: '1' },
        ],
      }),
    );

    const result = await search({ query: 'test' }, settings);

    expect(result.provider).toBe('zai');
    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.title).toBe('Z Result');
  });

  it('auto-selects first provider with key when no default set', async () => {
    const settings: WebToolSettings = {
      providers: { kimi: { apiKey: 'kimi-key' } },
    };
    mockFetch
      .mockResolvedValueOnce(okJson({ tools: KIMI_FORMULA_TOOLS }))
      .mockResolvedValueOnce(kimiAnswer('auto kimi'));

    const result = await search({ query: 'test' }, settings);
    expect(result.provider).toBe('kimi');
  });

  it('throws when no provider configured', async () => {
    await expect(search({ query: 'test' }, {})).rejects.toThrow('No search provider configured');
  });

  it('throws on HTTP error', async () => {
    const settings: WebToolSettings = {
      search: { provider: 'tavily' },
      providers: { tavily: { apiKey: 'key' } },
    };
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      text: async () => 'Unauthorized',
    });

    await expect(search({ query: 'test' }, settings)).rejects.toThrow('Tavily API error 401');
  });
});
