import {
  agentToolErrorResult,
  describeToolError,
  withAgentToolErrors,
} from '@amaster.ai/pi-shared';
import { isProjectTrusted } from '@amaster.ai/pi-shared/settings';
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { type TSchema, Type } from 'typebox';
import {
  loadWebToolSettings,
  providerDefaults,
  resolveImageSearchProvider,
  resolveProvider,
  resolveSearchProvider,
} from './config.js';
import { webFetch } from './fetch.js';
import type { ImageSearchParams, SearchParams, SearchResponse } from './providers/index.js';
import { getProvider } from './providers/index.js';
import type { XaiProvider } from './providers/xai.js';
import { search } from './search.js';
import { summarizeContent } from './summary.js';
import {
  boundText,
  fetchOutput,
  fetchOutputSchema,
  searchOutput,
  searchOutputSchema,
} from './tool-output.js';
import type { WebToolSettings } from './types.js';
import { supportsLocalImages } from './utils/image.js';

export {
  loadWebToolSettings,
  resolveFetchProvider,
  resolveImageSearchProvider,
  resolveProvider,
  resolveSearchProvider,
} from './config.js';
export { type WebFetchParams, type WebFetchResponse, webFetch } from './fetch.js';
export {
  type FetchResponse,
  getProvider,
  type ImageSearchParams,
  type ResolvedProvider,
  type SearchParams,
  type SearchResponse,
  type SearchResult,
  type WebProvider,
} from './providers/index.js';
export { search } from './search.js';
export type {
  ProviderConfig,
  WebToolSettings,
} from './types.js';

const coordinate = Type.Optional(Type.Number({ minimum: 0, maximum: 1 }));
const region = Type.Object(
  { x_min: coordinate, y_min: coordinate, x_max: coordinate, y_max: coordinate },
  { additionalProperties: false },
);
const referenceImage = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    region: Type.Optional(region),
  },
  {
    additionalProperties: false,
    description:
      'Local image file inside the workspace. Optional crop coordinates range from 0 to 1.',
  },
);

const reverseImageSearchParameters = Type.Object({
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 10000 })),
  image: Type.Optional(referenceImage),
});

function imageCommand(args: string): ImageSearchParams {
  const match = /^--image(?:\s+(?:"([^"]+)"|(\S+)))?(?:\s+([\s\S]+))?$/.exec(args);
  if (!match) return { query: args };
  const path = match[1] ?? match[2] ?? '';
  return { image: { path }, ...(match[3] && { query: match[3] }) };
}

function formatImageSearch(response: SearchResponse): string {
  const lines: string[] = [];
  lines.push(`## Image Search Results (${response.provider})`);
  lines.push(`**Query:** ${response.query}`);
  lines.push('');

  if (response.answer) {
    lines.push('### Answer');
    lines.push(response.answer);
    lines.push('');
  }

  if (response.results.length > 0) {
    lines.push('### Images');
    for (const r of response.results) {
      lines.push(`- [${r.title}](${r.url})`);
      if (r.content) lines.push(`  ${r.content}`);
    }
    lines.push('');
  }

  if (!response.answer && response.results.length === 0) {
    lines.push('No images returned by the provider. Consider rephrasing the query.');
    lines.push('');
  }

  return lines.join('\n');
}

function describeError(operation: string, error: unknown) {
  const failure = describeToolError(operation, error);
  const { errorCategory, httpStatus } = failure;
  console.error(
    `[pi-web-access] ${operation} failed (category=${errorCategory}${httpStatus ? `, HTTP ${httpStatus}` : ''})`,
  );
  return failure;
}

export default function piWebToolExtension(pi: ExtensionAPI): void {
  let settings: WebToolSettings = {};
  const registerTool = <P extends TSchema>(tool: ToolDefinition<P>) =>
    pi.registerTool({
      ...tool,
      execute: withAgentToolErrors(tool, pi, 'pi-web-access'),
    });

  pi.on('session_start', async (_event: unknown, ctx: ExtensionContext) => {
    settings = loadWebToolSettings(ctx.cwd, isProjectTrusted(ctx));

    const searchResolved = resolveSearchProvider(settings);
    const hasSearch =
      !('error' in searchResolved) &&
      (Boolean(searchResolved.apiKey) ||
        (providerDefaults[searchResolved.id].keyless &&
          settings.search?.provider === searchResolved.id));
    const hasFetch = Boolean(settings.fetch?.provider) || Boolean(settings.fetch?.summary);

    if (hasSearch) {
      const runSearch = async (searchParams: SearchParams, signal?: AbortSignal) => {
        const response = searchOutput(await search(searchParams, settings, signal));
        const lines: string[] = [];
        lines.push(`## Web Search Results (${response.provider})`);
        lines.push(`**Query:** ${response.query}`);
        lines.push('');

        if (response.answer) {
          lines.push('### Answer');
          lines.push(response.answer);
          lines.push('');
        } else if (response.results.length > 0) {
          lines.push(
            '_The provider did not generate an answer. Sources gathered during the search are listed below._',
          );
          lines.push('');
        }

        if (response.results.length > 0) {
          lines.push('### Sources');
          for (const r of response.results) {
            lines.push(`- [${r.title}](${r.url})`);
            if (r.score !== undefined) lines.push(`  *Relevance: ${r.score.toFixed(2)}*`);
            if (r.content) lines.push(`  ${r.content}`);
          }
          lines.push('');
        }

        if (!response.answer && response.results.length === 0) {
          lines.push('No results returned by the provider. Consider rephrasing the query.');
          lines.push('');
        }

        if (response.truncated)
          lines.unshift('[Result truncated: some source metadata or text was omitted.]');
        const text = boundText(lines.join('\n'));
        return {
          content: [{ type: 'text' as const, text }],
          details: undefined,
          structuredContent: response,
        };
      };

      registerTool({
        name: 'web_search',
        outputSchema: searchOutputSchema,
        label: 'WebSearch',
        promptSnippet: 'Search the web for current information and filter source URLs by hostname.',
        promptGuidelines: [
          'Use web_search for current information and cite relevant source URLs.',
          'For domain-restricted web_search requests, verify claims against the returned sources. Provider-generated answers can use other sites.',
        ],
        description: [
          '- Searches the web and returns results to inform responses',
          '- Provides up-to-date information for current events and recent data',
          '- Returns search results with titles, URLs, and content snippets, or a synthesized answer',
          '- Domain filters apply to source URLs by hostname, including subdomains. Exclusions win. They do not constrain generated answers.',
          ...(searchResolved.id === 'kimi'
            ? [
                {
                  basic:
                    '- Kimi Basic returns snippets and links. Domain filters run locally. It ignores topic and timeRange.',
                  pro: '- Kimi Pro returns relevant passages and links. It supports timeRange and up to five upstream site filters. It ignores topic.',
                  formula: '- Kimi Formula returns an answer without a filterable source list.',
                }[searchResolved.searchMode ?? 'basic'],
              ]
            : []),
          ...(searchResolved.id === 'deepseek'
            ? [
                '- DeepSeek queries, including domain and date filters, must fit within 128 Unicode characters. Returns sources without a synthesized answer; topic is ignored.',
              ]
            : []),
          ...(searchResolved.id === 'tinyfish'
            ? [
                '- TinyFish returns one page of results, cut to maxResults. Queries must fit within 2000 characters; includeDomains and excludeDomains take hostnames only.',
              ]
            : []),
          ...(searchResolved.id === 'searchapi'
            ? [
                '- SearchApi returns one page of Google results (at most 10), cut to maxResults, and ignores topic. includeDomains and excludeDomains take hostnames only. Some URLs are google.com/goto redirects that may not open the source page; their title ends with the source site, when known.',
              ]
            : []),
          ...(searchResolved.id === 'cloudflare'
            ? [
                '- Cloudflare returns at most 10 results and ignores topic and timeRange. Domain filters run locally.',
              ]
            : []),
          '',
          'After answering, include a "Sources:" section listing relevant URLs as markdown hyperlinks.',
        ].join('\n'),
        parameters: Type.Object({
          query: Type.String({ description: 'The search query to execute.' }),
          maxResults: Type.Optional(
            Type.Number({
              minimum: 1,
              maximum: 20,
              description: 'Max results to return (default 5).',
            }),
          ),
          topic: Type.Optional(
            Type.Unsafe<'general' | 'news'>({
              type: 'string',
              enum: ['general', 'news'],
              description: 'Topic category. Must be one of: "general", "news".',
            }),
          ),
          timeRange: Type.Optional(
            Type.Unsafe<'day' | 'week' | 'month' | 'year'>({
              type: 'string',
              enum: ['day', 'week', 'month', 'year'],
              description:
                'Filter results by recency. Must be one of: "day", "week", "month", "year".',
            }),
          ),
          includeDomains: Type.Optional(
            Type.Array(Type.String(), {
              description: 'Include only these hostnames and their subdomains.',
            }),
          ),
          excludeDomains: Type.Optional(
            Type.Array(Type.String(), {
              description: 'Exclude these hostnames and their subdomains.',
            }),
          ),
        }),
        async execute(
          _toolCallId: string,
          params: Record<string, unknown>,
          signal: AbortSignal | undefined,
          _onUpdate: unknown,
          _ctx: ExtensionContext,
        ) {
          return runSearch(params as unknown as SearchParams, signal);
        },
      });
      pi.registerCommand('web-search', {
        description: 'Search the web. Usage: /web-search <query>',
        async handler(args, cmdCtx) {
          const query = args.trim();
          if (!query) {
            cmdCtx.ui.notify('Usage: /web-search <query>', 'warning');
            return;
          }
          try {
            const result = await runSearch({ query }, cmdCtx.signal);
            cmdCtx.ui.notify(result.content[0]!.text, 'info');
          } catch (error) {
            if (cmdCtx.signal?.aborted) throw error;
            cmdCtx.ui.notify(describeError('web-search', error).error, 'error');
          }
        },
      });
    }

    if (hasFetch) {
      const runFetch = async (
        fetchParams: { url: string; prompt: string },
        fetchCtx: ExtensionContext,
        signal?: AbortSignal,
      ) => {
        const result = await webFetch({ url: fetchParams.url }, settings, undefined, signal);

        let content = result.content;
        if (settings.fetch?.summary) {
          try {
            content = await summarizeContent(
              content,
              fetchParams.prompt,
              settings.fetch.summary,
              fetchCtx,
              signal,
            );
          } catch (error) {
            signal?.throwIfAborted();
            const failure = describeError('Summary model request', error);
            const result = agentToolErrorResult({
              code: 'web_fetch_summary_failed',
              message: 'The page was fetched, but summarization failed.',
              cause: { source: 'Summary model', message: failure.error },
              ...(failure.errorCategory === 'configuration_error'
                ? {}
                : { recovery: 'Use a browser to read the page.' }),
            });
            return {
              ...result,
              details: undefined,
              structuredContent: {
                ...result.structuredContent,
                errorCategory: failure.errorCategory,
                ...(failure.httpStatus ? { httpStatus: failure.httpStatus } : {}),
              },
            };
          }
        }

        const lines: string[] = [];
        lines.push(`## ${result.title}`);
        lines.push(`**Source:** ${result.url}`);
        lines.push('');
        lines.push(content);

        const structuredContent = fetchOutput({ ...result, content });
        if (structuredContent.truncated)
          lines.unshift(
            '[Partial page: some content was omitted. Use focused search or a browser to inspect missing sections; avoid repeating the same full-page fetch.]',
          );
        const text = boundText(lines.join('\n'));
        return {
          content: [{ type: 'text' as const, text }],
          details: undefined,
          structuredContent,
        };
      };

      registerTool({
        name: 'web_fetch',
        outputSchema: fetchOutputSchema,
        label: 'WebFetch',
        description: [
          'Retrieve content from a public HTTP(S) URL.',
          settings.fetch?.summary
            ? 'The configured summary model extracts or summarizes the fetched content according to prompt; returns its response.'
            : 'Returns fetched content directly; prompt is not applied because no summary model is configured. Analyze the returned content yourself.',
          'Loopback, private, link-local, metadata, credentialed, and unsafe redirect destinations are rejected.',
          'Truncated results are partial evidence. Use focused web_search or a browser on the source URL to retrieve missing sections; do not assume omitted information is absent.',
        ].join('\n'),
        parameters: Type.Object({
          url: Type.String({ description: 'The public HTTP(S) URL to fetch content from.' }),
          prompt: Type.String({
            description:
              'Extraction instructions for the configured summary model. Required for compatibility; ignored when summary is disabled.',
          }),
        }),
        async execute(
          _toolCallId: string,
          params: Record<string, unknown>,
          signal: AbortSignal | undefined,
          _onUpdate: unknown,
          fetchCtx: ExtensionContext,
        ) {
          return runFetch(params as unknown as { url: string; prompt: string }, fetchCtx, signal);
        },
      });
      pi.registerCommand('web-fetch', {
        description: 'Fetch a public URL: /web-fetch <url> [extraction instructions]',
        async handler(args, cmdCtx) {
          const [url, ...instructions] = args.trim().split(/\s+/);
          if (!url) {
            cmdCtx.ui.notify('Usage: /web-fetch <url> [extraction instructions]', 'warning');
            return;
          }
          try {
            const result = await runFetch(
              { url, prompt: instructions.join(' ') || 'Summarize this page.' },
              cmdCtx,
              cmdCtx.signal,
            );
            cmdCtx.ui.notify(
              result.content[0]!.text,
              'isError' in result && result.isError ? 'error' : 'info',
            );
          } catch (error) {
            if (cmdCtx.signal?.aborted) throw error;
            cmdCtx.ui.notify(describeError('web-fetch', error).error, 'error');
          }
        },
      });
    }

    // x_search: only register when xai provider has an API key
    const xaiResolved = resolveProvider('xai', settings);
    const hasXai = !('error' in xaiResolved) && Boolean(xaiResolved.apiKey);
    if (hasXai) {
      const runXSearch = async (
        xParams: {
          query: string;
          allowedHandles?: string[];
          excludedHandles?: string[];
          fromDate?: string;
          toDate?: string;
        },
        signal?: AbortSignal,
      ) => {
        const xaiProvider = getProvider('xai') as XaiProvider;
        const response = searchOutput(await xaiProvider.xsearch(xParams, xaiResolved, signal));

        const lines: string[] = [];
        lines.push(`## X Search Results`);
        lines.push(`**Query:** ${response.query}`);
        lines.push('');

        if (response.answer) {
          lines.push('### Answer');
          lines.push(response.answer);
          lines.push('');
        }

        if (response.results.length > 0) {
          lines.push('### Sources');
          for (const r of response.results) {
            lines.push(`- [${r.title}](${r.url})`);
            if (r.content) lines.push(`  ${r.content}`);
          }
          lines.push('');
        }

        if (response.truncated)
          lines.unshift('[Result truncated: some source metadata or text was omitted.]');
        const text = boundText(lines.join('\n'));
        return {
          content: [{ type: 'text' as const, text }],
          details: undefined,
          structuredContent: response,
        };
      };
      registerTool({
        name: 'x_search',
        outputSchema: searchOutputSchema,
        label: 'XSearch',
        description: [
          '- Searches X (Twitter) for posts, threads, and social media content',
          '- Returns real-time social media insights with citations',
          '- Supports filtering by X handles and date ranges',
          '- Use this tool when you need information from X/Twitter specifically',
        ].join('\n'),
        parameters: Type.Object({
          query: Type.String({ description: 'The search query to execute on X.' }),
          allowedHandles: Type.Optional(
            Type.Array(Type.String(), {
              description: 'Only include posts from these X handles (max 20).',
            }),
          ),
          excludedHandles: Type.Optional(
            Type.Array(Type.String(), {
              description: 'Exclude posts from these X handles (max 20).',
            }),
          ),
          fromDate: Type.Optional(Type.String({ description: 'Start date in YYYY-MM-DD format.' })),
          toDate: Type.Optional(Type.String({ description: 'End date in YYYY-MM-DD format.' })),
        }),
        async execute(
          _toolCallId: string,
          params: Record<string, unknown>,
          signal: AbortSignal | undefined,
          _onUpdate: unknown,
          _ctx: ExtensionContext,
        ) {
          return runXSearch(params as unknown as Parameters<typeof runXSearch>[0], signal);
        },
      });
      pi.registerCommand('x-search', {
        description: 'Search X (Twitter). Usage: /x-search <query>',
        async handler(args, cmdCtx) {
          const query = args.trim();
          if (!query) {
            cmdCtx.ui.notify('Usage: /x-search <query>', 'warning');
            return;
          }
          try {
            const result = await runXSearch({ query }, cmdCtx.signal);
            cmdCtx.ui.notify(result.content[0]!.text, 'info');
          } catch (error) {
            if (cmdCtx.signal?.aborted) throw error;
            cmdCtx.ui.notify(describeError('x-search', error).error, 'error');
          }
        },
      });
    }

    const imageSearchResolved = resolveImageSearchProvider(settings);
    const hasImageSearch = !('error' in imageSearchResolved) && Boolean(imageSearchResolved.apiKey);
    if (hasImageSearch) {
      const reverse = imageSearchResolved.id === 'deepseek' && supportsLocalImages;
      const usage = reverse
        ? '/image-search <query> or /image-search --image <path> [query]'
        : '/image-search <query>';
      const runImageSearch = async (params: ImageSearchParams, signal?: AbortSignal) => {
        const provider = getProvider(imageSearchResolved.id);
        if (!provider) {
          throw new Error(`Provider "${imageSearchResolved.id}" is not registered.`);
        }
        const response = searchOutput(
          await provider.imageSearch(params, imageSearchResolved, signal, ctx.cwd),
        );
        return {
          content: [
            {
              type: 'text' as const,
              text: boundText(
                `${response.truncated ? '[Result truncated]\n' : ''}${formatImageSearch(response)}`,
              ),
            },
          ],
          details: undefined,
          structuredContent: response,
        };
      };

      registerTool({
        name: 'image_search',
        outputSchema: searchOutputSchema,
        label: 'ImageSearch',
        promptSnippet: reverse ? 'Find images by text or reference image.' : 'Find images by text.',
        promptGuidelines: [
          reverse
            ? 'Use image_search with query for text search or image.path for reverse search. Download remote images to the workspace first. Only share images the user intends to send to DeepSeek.'
            : 'Use image_search to find existing images by description.',
        ],
        description: reverse
          ? 'Find image URLs by text, reference image, or both.'
          : 'Find image URLs by text description.',
        parameters: reverse
          ? reverseImageSearchParameters
          : Type.Object({
              query: Type.String({ description: 'Description of the images to search for.' }),
            }),
        async execute(
          _toolCallId: string,
          params: Record<string, unknown>,
          signal: AbortSignal | undefined,
          _onUpdate: unknown,
          _ctx: ExtensionContext,
        ) {
          return runImageSearch(params as ImageSearchParams, signal);
        },
      });

      pi.registerCommand('image-search', {
        description: `Search the web for images. Usage: ${usage}`,
        async handler(args, cmdCtx) {
          const query = args.trim();
          if (!query) {
            cmdCtx.ui.notify(`Usage: ${usage}`, 'warning');
            return;
          }
          try {
            cmdCtx.ui.notify(
              (await runImageSearch(imageCommand(query), cmdCtx.signal)).content[0]!.text,
              'info',
            );
          } catch (error) {
            if (cmdCtx.signal?.aborted) throw error;
            cmdCtx.ui.notify(describeError('image-search', error).error, 'error');
          }
        },
      });
    }
  });
}
