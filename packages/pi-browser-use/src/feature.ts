import type { FeatureContext, FeatureTool } from '@amaster.ai/pi-shared';
import {
  classifyError,
  describeToolError,
  type FeatureHost,
  withAgentToolErrors,
} from '@amaster.ai/pi-shared';
import {
  isProjectTrusted,
  loadPiSettings,
  type PiSettingsOptions,
} from '@amaster.ai/pi-shared/settings';
import { StringEnum } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import {
  type BrowserSessionMode,
  type BrowserUseConfig,
  configToArgs,
  resolveConfig,
  type VisionModelConfig,
} from './config.js';
import { DevToolsClient } from './devtools-client.js';
import { prepareBrowserProfile } from './profile.js';
import { readBrowserSessionBinding } from './session-backend.js';
import {
  BrowserSessionError,
  BrowserToolNotDispatched,
  SESSION_ACTIONS,
  SESSION_DESCRIPTION,
  sessionRefusalResult,
  sessionToolResult,
} from './session-control.js';
import { augmentToolDescription } from './tool-augment.js';
import { buildGroups, CORE_TOOLS, GROUP_SUMMARIES, loadCategoryMap } from './tool-groups.js';
import { toToolContent } from './tool-result.js';

export {
  type CloudBrowserProvider,
  createBrowserAdapter,
  createCloudBrowserAdapter,
} from './adapter.js';
export { type ConnectionState, DevToolsClient } from './devtools-client.js';
export type {
  BrowserAdapter,
  BrowserLifecycleAdapter,
  BrowserSessionConfig,
  HttpBrowserBackend,
  ManagedBrowser,
} from './session-backend.js';
export { createHttpBrowserAdapter, readBrowserSessionBinding } from './session-backend.js';
export { BrowserSessionClient, listBrowserSessionRecords } from './session-client.js';
export { BrowserSessionError } from './session-control.js';
export { serveBrowserSession } from './session-server.js';
export type { BrowserSessionMode, BrowserUseConfig, VisionModelConfig };
export { configToArgs, resolveConfig };

// All upstream tools are re-exported with this prefix to avoid name collisions with other extensions.
const TOOL_PREFIX = 'browser_';
function pageRoutingGuidance(enabled: boolean) {
  return enabled
    ? {
        promptSnippet: 'Use browser_list_pages first, then pass its numeric pageId.',
        promptGuidelines: [
          'Call browser_list_pages before page-scoped tools to obtain the current numeric pageId.',
          'Pass pageId explicitly instead of relying on shared browser_select_page state.',
          'After a timeout or recovery notice, do not replay the action. Refresh page IDs and snapshot UIDs and inspect the actual state before continuing.',
        ],
      }
    : {};
}

/** Read pi-browser-use settings, including the project layer only when trusted. */
function loadConfigFromFile(options?: PiSettingsOptions): BrowserUseConfig {
  const config = loadPiSettings<BrowserUseConfig>('pi-browser-use', {
    ...options,
  });
  // Management credentials and executable adapters are host/user configuration only.
  const session = loadPiSettings<BrowserUseConfig>('pi-browser-use', {
    ...options,
    projectTrusted: false,
  }).session;
  if (session) config.session = session;
  else delete config.session;
  return config;
}

/**
 * pi-coding-agent extension entry point.
 *
 * On session_start: spawns chrome-devtools-mcp, discovers upstream tools,
 * and registers each one via pi.registerTool() with a "browser_" prefix.
 * On session_shutdown: tears down the subprocess.
 *
 * Config is loaded from config.json["pi-browser-use"] in the working directory.
 */
export function registerFeature(host: FeatureHost): void {
  const registerTool = (tool: FeatureTool) =>
    host.tool({
      ...tool,
      execute: withAgentToolErrors(
        tool,
        host.errorHost,
        'pi-browser-use',
        'The action may have completed. Inspect the current page before retrying.',
      ),
    });

  let config: BrowserUseConfig | undefined;
  let client: DevToolsClient | undefined;
  const upstreamToolNames = new Set<string>();
  let toolGroups = new Map<string, string[]>();

  const TOOLS_META_TOOL = `${TOOL_PREFIX}tools`;

  async function ensureConnected(signal?: AbortSignal): Promise<void> {
    if (!client) {
      throw new BrowserToolNotDispatched(
        new BrowserSessionError('The browser session is unavailable.'),
      );
    }
    try {
      await client.ensureReady(signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new BrowserToolNotDispatched(error);
    }
  }

  function formatGroupList(): string {
    const active = new Set(host.getActiveTools());
    const lines = ['Browser tool groups:'];
    for (const [name, tools] of toolGroups) {
      const activeCount = tools.filter((tool) => active.has(`${TOOL_PREFIX}${tool}`)).length;
      const suffix =
        activeCount === 0
          ? 'inactive'
          : activeCount === tools.length
            ? 'active'
            : `${activeCount}/${tools.length} active`;
      lines.push(
        `- ${name} (${tools.length} tools, ${suffix}): ${GROUP_SUMMARIES[name] ?? GROUP_SUMMARIES.other}`,
      );
    }
    lines.push(`Activate a group with ${TOOLS_META_TOOL} group=<name> or /browser-tools <name>.`);
    return lines.join('\n');
  }

  function activateGroup(group: string): { activated: string[]; alreadyActive: boolean } {
    const wanted = (toolGroups.get(group) ?? []).map((tool) => `${TOOL_PREFIX}${tool}`);
    const active = host.getActiveTools();
    const toAdd = wanted.filter((name) => !active.includes(name));
    if (toAdd.length > 0) host.setActiveTools([...active, ...toAdd]);
    return { activated: wanted, alreadyActive: toAdd.length === 0 && wanted.length > 0 };
  }

  function applyToolProfile(): void {
    if (config?.slim || (config?.toolProfile !== 'core' && config?.toolProfile !== 'lazy')) return;
    const core = new Set(CORE_TOOLS);
    host.setActiveTools(
      host
        .getActiveTools()
        .filter((name) => !upstreamToolNames.has(name) || core.has(name.slice(TOOL_PREFIX.length))),
    );
  }

  function registerToolGroupSurface(): void {
    registerTool({
      name: TOOLS_META_TOOL,
      exposure: 'model-only',
      label: TOOLS_META_TOOL,
      description:
        'List and activate additional browser tool groups (derived from chrome-devtools-mcp categories: input, navigation, debugging, network, emulation, memory, performance, ...). Call without arguments to list groups and their activation status.',
      parameters: Type.Object({
        group: Type.Optional(
          Type.String({ description: 'Tool group to activate. Omit to list available groups.' }),
        ),
      }),
      promptSnippet:
        'List or activate extra browser tool groups when the core tools are insufficient',
      promptGuidelines: [
        `Only the core browser tools are active by default. When a task needs network inspection, console details, emulation, heap snapshots, or performance tracing, call ${TOOLS_META_TOOL} with the matching group first — the group's tools become available on the next turn.`,
      ],
      prepareLoadout: (loadout) =>
        loadout.declared.some((tool) => tool.name === 'tool_search')
          ? { hiddenDeclarations: [TOOLS_META_TOOL] }
          : undefined,
      async execute(
        _toolCallId: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
      ) {
        const discoveryError = await retryDiscovery(signal);
        if (discoveryError) {
          const text = discoveryError.cause
            ? `${discoveryError.error}\nCause: ${discoveryError.cause}`
            : discoveryError.error;
          return {
            content: [{ type: 'text' as const, text }],
            details: undefined,
            structuredContent: {
              error: discoveryError.error,
              ...(discoveryError.cause ? { cause: discoveryError.cause } : {}),
              errorCategory: discoveryError.errorCategory,
              ...(discoveryError.httpStatus ? { httpStatus: discoveryError.httpStatus } : {}),
            },
            isError: true,
          };
        }
        const group = typeof params.group === 'string' ? params.group : undefined;
        if (!group) {
          return {
            content: [{ type: 'text' as const, text: formatGroupList() }],
            details: undefined,
          };
        }
        if (!toolGroups.has(group)) {
          const available = [...toolGroups.keys()];
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  available.length === 0
                    ? 'No browser tool groups available — the browser bridge is not connected yet.'
                    : `Unknown group "${group}". Available: ${available.join(', ')}`,
              },
            ],
            details: undefined,
            isError: true,
          };
        }
        const { activated, alreadyActive } = activateGroup(group);
        return {
          content: [
            {
              type: 'text' as const,
              text: `${alreadyActive ? 'Already active' : 'Activated'} group "${group}" (${activated.length} tools): ${activated.join(', ')}. These tools are available from the next turn.`,
            },
          ],
          details: undefined,
        };
      },
    });

    host.command('browser-tools', {
      description: 'List or activate browser tool groups',
      getArgumentCompletions: (argumentPrefix) => {
        const prefix = argumentPrefix.trim().toLowerCase();
        return [...toolGroups.keys()]
          .filter((name) => name.startsWith(prefix))
          .map((name) => ({
            value: name,
            label: name,
            description: GROUP_SUMMARIES[name] ?? GROUP_SUMMARIES.other ?? '',
          }));
      },
      async handler(args, ctx) {
        const discoveryError = await retryDiscovery(ctx.signal);
        if (discoveryError) {
          ctx.ui.notify(
            discoveryError.cause
              ? `${discoveryError.error}\nCause: ${discoveryError.cause}`
              : discoveryError.error,
            'error',
          );
          return;
        }
        const group = String(args ?? '')
          .trim()
          .toLowerCase();
        if (!group) {
          ctx.ui.notify(formatGroupList(), 'info');
          return;
        }
        if (!toolGroups.has(group)) {
          ctx.ui.notify(
            `pi-browser-use: unknown group "${group}". Available: ${[...toolGroups.keys()].join(', ') || '(none — browser not connected)'}`,
            'warning',
          );
          return;
        }
        const { activated, alreadyActive } = activateGroup(group);
        ctx.ui.notify(
          `pi-browser-use: ${alreadyActive ? 'already active' : 'activated'} "${group}" (${activated.length} tools).`,
          'info',
        );
      },
    });
  }

  let discovery: Promise<void> | undefined;

  /** Register upstream tools and groups; concurrent callers share one attempt. */
  function discoverUpstreamTools(signal?: AbortSignal): Promise<void> {
    if (discovery) return discovery;
    const attempt = (async () => {
      await registerUpstreamTools(signal);
      toolGroups = buildGroups(
        [...upstreamToolNames].map((name) => name.slice(TOOL_PREFIX.length)),
        await loadCategoryMap(),
      );
      applyToolProfile();
    })().finally(() => {
      if (discovery === attempt) discovery = undefined;
    });
    discovery = attempt;
    return attempt;
  }

  /** Retry discovery when no groups exist; returns a described failure on error. */
  async function retryDiscovery(
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof describeToolError> | undefined> {
    if (toolGroups.size > 0) return;
    try {
      await discoverUpstreamTools(signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      const failure = describeToolError(
        'Browser tool discovery',
        error,
        'Check that Chrome and chrome-devtools-mcp can start, then retry.',
      );
      console.error(`[pi-browser-use] tool discovery failed (category=${failure.errorCategory})`);
      return failure;
    }
  }

  async function registerUpstreamTools(signal?: AbortSignal): Promise<void> {
    // Inspect the host, since the extension's installed peer can be a different version.
    const nativeDiscovery = host.getAllTools?.().some((tool) => 'exposure' in tool) ?? false;
    if (!client) throw new BrowserSessionError('The browser session is unavailable.');
    const upstreamTools = await client.listAllTools(signal);

    for (const tool of upstreamTools) {
      const prefixedName = `${TOOL_PREFIX}${tool.name}`;
      const originalName = tool.name;
      upstreamToolNames.add(prefixedName);
      const description = augmentToolDescription(originalName, tool.description ?? '');
      const routingGuidance = pageRoutingGuidance(
        tool.inputSchema.required?.includes('pageId') ?? false,
      );

      let exposure: 'direct' | 'deferred';
      if (config?.slim || config?.toolProfile === 'full') {
        exposure = 'direct';
      } else if (config?.toolProfile === 'lazy') {
        exposure = 'deferred';
      } else {
        exposure = CORE_TOOLS.includes(originalName) ? 'direct' : 'deferred';
      }

      registerTool({
        name: prefixedName,
        label: prefixedName,
        ...(nativeDiscovery
          ? {
              namespace: {
                name: 'browser',
                aliases: ['browser_use'],
                description: 'Browser automation',
              },
              exposure,
            }
          : {}),
        description,
        ...routingGuidance,
        parameters: Type.Unsafe(tool.inputSchema),
        async execute(
          _toolCallId: string,
          params: Record<string, unknown>,
          signal: AbortSignal | undefined,
          _onUpdate: unknown,
          _ctx: FeatureContext,
        ) {
          try {
            await ensureConnected(signal);
            const result = await client!.callTool(originalName, params, signal);
            return { ...toToolContent(result, originalName), details: undefined };
          } catch (error) {
            if (signal?.aborted) throw error;
            const refusal = sessionRefusalResult(error);
            if (!refusal) throw error;
            return { ...refusal, details: undefined };
          }
        },
      });
    }
  }

  registerToolGroupSurface();
  function registerSessionSurface() {
    registerTool({
      name: 'browser_session',
      label: 'Browser session',
      description: SESSION_DESCRIPTION,
      promptSnippet:
        'Inspect a session without attaching, or retain the original page for a human handoff.',
      promptGuidelines: [
        'Use browser_session retain before a human handoff and release when complete. Release disconnects parking-enabled sessions and resets stalled or failed external session bridges.',
        'After reattachment, call browser_list_pages and take a fresh snapshot before using element UIDs.',
      ],
      parameters: Type.Object({ action: StringEnum(SESSION_ACTIONS) }),
      prepareLoadout: () =>
        config?.session?.enabled ? undefined : { hiddenDeclarations: ['browser_session'] },
      async execute(_id, params, signal) {
        return sessionToolResult(
          (params as { action: string }).action,
          config?.session?.enabled && client
            ? (action, callerSignal) => client!.sessionControl(action, callerSignal)
            : undefined,
          signal,
        );
      },
    });
    host.command('browser-session', {
      description: 'Retain, inspect, or release the current browser session',
      async handler(args, ctx) {
        const result = await sessionToolResult(
          args.trim() || 'status',
          config?.session?.enabled && client
            ? (action, signal) => client!.sessionControl(action, signal)
            : undefined,
          ctx.signal,
        );
        ctx.ui.notify(result.content[0]!.text, result.isError ? 'warning' : 'info');
      },
    });
  }

  host.listen('session_start', async (_event, ctx) => {
    config = resolveConfig(
      loadConfigFromFile({
        cwd: ctx.cwd,
        projectTrusted: isProjectTrusted(ctx),
      }),
    );
    if (!config.session?.enabled) prepareBrowserProfile(config);
    client = new DevToolsClient(config, readBrowserSessionBinding(config));
    if (config.session?.enabled) registerSessionSurface();
    else host.setActiveTools(host.getActiveTools().filter((name) => name !== 'browser_session'));
    upstreamToolNames.clear();
    toolGroups = new Map();
    discovery = undefined;
    try {
      await discoverUpstreamTools(ctx.signal);
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      console.error(
        `[pi-browser-use] startup discovery failed (category=${classifyError(error).errorCategory})`,
      );
      ctx.ui.notify(
        `pi-browser-use: browser bridge unavailable; ${TOOLS_META_TOOL} or /browser-tools retries discovery.`,
        'warning',
      );
    }
  });

  host.listen('session_shutdown', async () => {
    if (client) {
      await client.close();
      client = undefined;
    }
  });
}
