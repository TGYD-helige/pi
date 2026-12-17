import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  agentToolErrorResult,
  classifyError,
  describeToolError,
  withAgentToolErrors,
} from '@amaster.ai/pi-shared';
import { isProjectTrusted } from '@amaster.ai/pi-shared/settings';
import { StringEnum } from '@earendil-works/pi-ai';
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
  type ComputerUseConfig,
  loadAuthorizationConfigAsync,
  loadConfigFromFile,
  resolveConfig,
} from './config.js';
import {
  desktopState,
  driverInterrupted,
  inputRoute,
  isBoundClick,
  isNativeClick,
  matchesWindow,
  observedWindow,
  stillVisible,
  type WindowIdentity,
  WindowLock,
} from './handover.js';
import {
  CuaDriverClient,
  CuaDriverRequestNotDispatched,
  correctLiveBundledTools,
  type DriverToolDefinition,
  isNamedSessionCursor,
  loadBundledTools,
  sanitizeSchemaFormats,
  waitForPromise,
} from './mcp-client.js';
import { CORE_TOOLS, TOOL_GROUP_NAMES, TOOL_GROUPS } from './tool-groups.js';
import { type McpToolResult, pickScreenshotProvenance, toPiToolResult } from './tool-result.js';
import { createPiVisionCaller } from './vision.js';

export {
  type ConnectionState,
  CuaDriverClient,
  type DriverLayout,
  resolveBundledTarget,
  resolveDriverLayout,
  resolveUnixSocketPath,
} from './mcp-client.js';
export type { ComputerUseConfig };
export { loadConfigFromFile, resolveConfig };

const TOOL_PREFIX = 'computer_use_';

const SHARED_DESKTOP_GUIDELINE =
  'Prefer background actions. For native clicks use computer_use_click with the fresh computer_use_get_window_state element_token, pid and window_id. Keep the same session. If omitted on read, omit it on every action. No pixels, modifiers or foreground clicks. Never escalate to physical input without interactive handover. Stop on target mismatch or user takeover. Verify uncertain outcomes with computer_use_get_window_state before retrying.';

// Pi can schedule several calls from a single model turn concurrently. Native
// input shares focus and pointer state, so preserve the model's action order.
const DESKTOP_INPUT_TOOLS = new Set([
  'launch_app',
  'click',
  'double_click',
  'right_click',
  'drag',
  'type_text',
  'press_key',
  'hotkey',
  'set_value',
  'scroll',
  'bring_to_front',
  'move_cursor',
  'invoke_menu',
  'run_steps',
  'run_script',
  'replay_trajectory',
  'escalate_session',
]);

const OPTIONAL_EXTENSION_HINTS: Record<string, string> = {
  get_window_state:
    'For text fields and documents, explicitly pass include_screenshot=false on every read. Omitting it returns an image. After input, add only since="latest". If the first read omitted query, omit query again even when verifying a single field. Keep max_depth and max_elements unchanged. Request an image when the tree cannot answer the question.',
  parse_visual_regions:
    'Requires optional Perception. If not_installed, use accessibility/browser state or screenshot reasoning, or consult computer_use_install_extension.',
  install_extension:
    'Uses a local signed catalog; does not download artifacts. On-demand setup: https://github.com/TGYD-helige/pi/blob/master/packages/pi-computer-use/README.md#optional-local-perception',
  start_recording:
    'Pi uses separate connections for unnamed and named calls. To record a named session, pass its label here and reuse it for the recorded actions and stop_recording.',
};

const HIGH_RISK_TOOLS = new Set([
  'browser_download',
  'browser_prepare',
  'browser_set_input_files',
  'clipboard_read',
  'clipboard_write',
  'install_ffmpeg',
  'kill_app',
  'start_recording',
]);

function isInside(relativePath: string): boolean {
  return (
    relativePath === '' ||
    (relativePath !== '..' &&
      !relativePath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativePath))
  );
}

async function approvedRecordingDir(value: unknown, cwd: string): Promise<string | undefined> {
  const root = path.resolve(cwd);
  const outputDir = path.resolve(cwd, String(value ?? ''));
  const lexicalRelative = path.relative(root, outputDir);
  if (!isInside(lexicalRelative)) return undefined;

  try {
    const canonicalRoot = await realpath(root);
    let existing = outputDir;
    const suffix: string[] = [];
    for (;;) {
      const info = await lstat(existing).catch(() => undefined);
      if (info) {
        if (!info.isDirectory() && !info.isSymbolicLink()) return undefined;
        if (existing === outputDir && info.isSymbolicLink()) return undefined;
        const canonical = path.resolve(await realpath(existing), ...suffix);
        const canonicalRelative = path.relative(canonicalRoot, canonical);
        return isInside(canonicalRelative) ? canonical : undefined;
      }
      const parent = path.dirname(existing);
      if (parent === existing) return undefined;
      suffix.unshift(path.basename(existing));
      existing = parent;
    }
  } catch {
    return undefined;
  }
}

function permissionHint(): string {
  switch (process.platform) {
    case 'darwin':
      return 'Check that Accessibility and Screen Recording permissions are granted in System Settings → Privacy & Security.';
    case 'win32':
      return 'Try running the application as Administrator, or check that UI Automation access is not blocked by security software.';
    default:
      return 'Check that the process has access to the display server (X11/Wayland) and required input permissions are configured.';
  }
}

function accessibilityHint(): string {
  switch (process.platform) {
    case 'darwin':
      return 'Accessibility permission not granted. The user needs to enable it in System Settings → Privacy & Security → Accessibility, then restart the app.';
    case 'win32':
      return 'UI Automation access denied. Try running the application as Administrator.';
    default:
      return 'Input automation access denied. Check that AT-SPI or equivalent accessibility service is available.';
  }
}

function screenRecordingHint(): string {
  switch (process.platform) {
    case 'darwin':
      return 'Screen Recording permission not granted. The user needs to enable it in System Settings → Privacy & Security → Screen & System Audio Recording, then restart the app.';
    case 'win32':
      return 'Screen capture failed. Try running the application as Administrator, or check that screen capture is not blocked by DRM or security policy.';
    default:
      return 'Screen capture failed. Check that the compositor allows screen capture (PipeWire portal or X11 access).';
  }
}

export default function computerUseExtension(pi: ExtensionAPI): void {
  const registerTool = (tool: ToolDefinition) =>
    pi.registerTool({
      ...tool,
      execute: withAgentToolErrors(
        tool,
        pi,
        'pi-computer-use',
        'The execution outcome is unknown. Read the current target state before retrying any action.',
      ),
    });

  let config: ComputerUseConfig | undefined;
  const automationFlag = 'computer-use-unsafe-automation';
  pi.registerFlag?.(automationFlag, {
    type: 'boolean',
    description:
      'Allow separately confirmed scripts, batches and replays that can click the wrong window.',
  });
  const windowFlag = 'computer-use-window';
  pi.registerFlag?.(windowFlag, {
    type: 'string',
    description: 'Limit native input to PID:exact window title, in background only.',
  });
  let windowLock: WindowLock | undefined;
  let pause: 'user' | 'read' | undefined;
  let lastWindow: WindowIdentity | undefined;
  let client: CuaDriverClient | undefined;
  let sessionAbortController: AbortController | undefined;
  let permissionProbe: Promise<void> | undefined;
  const approvedLaunchApprovalKeys = new Set<string>();
  const driverToolNames = new Set<string>();

  const TOOLS_META_TOOL = `${TOOL_PREFIX}tools`;

  async function ensureConnected(
    signal?: AbortSignal,
    options: {
      requestPermissions?: boolean;
      deferConnection?: boolean;
      context?: ExtensionContext;
    } = {},
  ): Promise<void> {
    signal?.throwIfAborted();
    if (!client) {
      if (!config) throw new Error('pi-computer-use: session not started');
      client = new CuaDriverClient(config);
    }
    const sessionClient = client;
    const sessionSignal = sessionAbortController?.signal;
    if (!sessionSignal) throw new Error('pi-computer-use: session not started');
    sessionSignal.throwIfAborted();
    const isMac = process.platform === 'darwin';
    const probePermissions = options.requestPermissions !== false && (isMac || options.context);
    if (!options.deferConnection || (probePermissions && !permissionProbe)) {
      await sessionClient.ensureReady(signal);
    }
    if (!probePermissions) return;

    sessionSignal.throwIfAborted();
    if (!permissionProbe) {
      permissionProbe = sessionClient
        .callTool('check_permissions', isMac ? { prompt: true } : {}, sessionSignal)
        .then(
          (permissions) => {
            const status = permissions.structuredContent;
            if (
              !isMac &&
              !sessionSignal.aborted &&
              (status?.accessibility === false || status?.screen_recording === false)
            ) {
              options.context?.ui.notify(`pi-computer-use: ${permissionHint()}`, 'warning');
            }
          },
          () => {
            if (!sessionSignal.aborted) {
              console.error(
                `[pi-computer-use] ${isMac ? 'macOS ' : ''}permission probe failed; requested tool will continue`,
              );
            }
          },
        );
    }
    await waitForPromise(permissionProbe, signal);
    sessionSignal.throwIfAborted();
  }

  async function confirmToolCall(
    toolName: string,
    params: Record<string, unknown>,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<{ allowed: boolean; errorResult?: ReturnType<typeof agentToolErrorResult> }> {
    const originSession = sessionAbortController;
    const isSameSession = () =>
      originSession !== undefined &&
      originSession === sessionAbortController &&
      !originSession.signal.aborted;
    const confirmSignal =
      originSession && signal
        ? AbortSignal.any([originSession.signal, signal])
        : (originSession?.signal ?? signal);

    if (params.locked_input === true && DESKTOP_INPUT_TOOLS.has(toolName)) {
      return {
        allowed: false,
        errorResult: agentToolErrorResult({
          code: 'locked_input_refused',
          message: 'Input was not executed. Unlock the screen and verify the target first.',
        }),
      };
    }
    const route = inputRoute(toolName, params);
    if (route && !ctx.hasUI) {
      return {
        allowed: false,
        errorResult: agentToolErrorResult({
          code: 'handover_required',
          message: `${toolName} was not executed. Physical input or automation that can take control requires interactive user confirmation.`,
          recovery: 'Stop. Do not retry through another delivery mode, batch, script or session.',
        }),
      };
    }
    if (
      (isNativeClick(toolName) && !isBoundClick(params, lastWindow)) ||
      ['drag', 'double_click', 'move_cursor'].includes(toolName) ||
      (['type_text', 'press_key', 'hotkey'].includes(toolName) &&
        (params.x !== undefined || params.y !== undefined)) ||
      (['run_steps', 'run_script', 'replay_trajectory'].includes(toolName) &&
        pi.getFlag?.(automationFlag) !== true)
    ) {
      return {
        allowed: false,
        errorResult: agentToolErrorResult({
          code: 'unbound_pointer_input',
          message: `${toolName} was not executed. Pointer input could reach another window after a focus change.`,
          recovery:
            'Read the intended window again. Use computer_use_click with its pid, window_id and fresh element_token in background, or ask the user to act manually.',
        }),
      };
    }
    if (isNativeClick(toolName)) params.delivery_mode = 'background';
    const needsAuthPolicy =
      Boolean(route) ||
      toolName === 'launch_app' ||
      HIGH_RISK_TOOLS.has(toolName) ||
      (toolName === 'install_extension' && params.confirm === true);
    if (!needsAuthPolicy) return { allowed: isSameSession() };

    let authConfig: ComputerUseConfig;
    try {
      authConfig = await loadAuthorizationConfigAsync({
        cwd: ctx.cwd,
        projectTrusted: isProjectTrusted(ctx),
        ...(confirmSignal ? { signal: confirmSignal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (!isSameSession()) return { allowed: false };
      console.error(
        `[pi-computer-use] authorization settings load failed (category=${classifyError(error).errorCategory})`,
      );
      return {
        allowed: false,
        errorResult: agentToolErrorResult({
          code: 'configuration_error',
          message: `${toolName} was not executed because pi-computer-use authorization settings are unreadable or invalid.`,
          recovery: 'Fix settings.json before retrying.',
        }),
      };
    }

    if (!isSameSession()) return { allowed: false };

    const confirmOptions = confirmSignal ? { signal: confirmSignal } : undefined;
    const awaitConfirmation = async (title: string, message: string): Promise<boolean> => {
      try {
        const approved = await waitForPromise(
          ctx.ui.confirm(title, message, confirmOptions),
          confirmSignal,
        );
        return approved && !signal?.aborted && isSameSession();
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!isSameSession()) return false;
        throw error;
      }
    };

    if (route) {
      const target = lastWindow;
      if (route === 'window' && (!target || !matchesWindow(target, params))) {
        return { allowed: false, errorResult: targetMismatch(toolName) };
      }
      const scope =
        route === 'window' && target
          ? `PID ${target.pid}, window ${target.windowId}, title ${JSON.stringify(target.title)}`
          : route === 'desktop'
            ? 'the entire desktop'
            : 'automation that may control multiple windows';
      const approved = await awaitConfirmation(
        'Allow one computer control action?',
        `Allow ${toolName} on ${scope}? This can move your real pointer, click or send keys. Only approve if you are handing over control for this call.\n${JSON.stringify(params).slice(0, 2000)}`,
      );
      if (!approved) lastWindow = undefined;
      return { allowed: approved };
    }
    const requestedRecordingDir = params.output_dir;
    if (toolName === 'launch_app' && authConfig.confirmAppLaunch !== false) {
      const target = String(
        params.bundle_id ??
          params.aumid ??
          params.name ??
          params.app_name ??
          params.path ??
          params.command ??
          'unknown app',
      );
      const approvalKey = JSON.stringify(
        Object.fromEntries(Object.entries(params).sort(([a], [b]) => a.localeCompare(b))),
      );
      if (approvedLaunchApprovalKeys.has(approvalKey)) return { allowed: true };
      if (!ctx.hasUI) return { allowed: false };
      const approved = await awaitConfirmation(
        'Allow computer use?',
        `Allow pi-computer-use to launch and control ${target} for this session?`,
      );
      if (approved && !signal?.aborted && isSameSession()) {
        approvedLaunchApprovalKeys.add(approvalKey);
        return { allowed: true };
      }
      return { allowed: false };
    }

    if (toolName === 'start_recording') {
      const outputDir = await approvedRecordingDir(requestedRecordingDir, ctx.cwd);
      if (!outputDir || !isSameSession()) return { allowed: false };
      params.output_dir = outputDir;
    }

    if (
      toolName === 'start_recording' ||
      ((HIGH_RISK_TOOLS.has(toolName) ||
        (toolName === 'install_extension' && params.confirm === true)) &&
        authConfig.confirmDangerousActions !== false)
    ) {
      if (!ctx.hasUI) return { allowed: false };
      const approved = await awaitConfirmation(
        'Confirm high-risk computer action',
        `Allow ${toolName} with arguments ${JSON.stringify(params)}?`,
      );
      if (!approved) return { allowed: false };
      if (toolName === 'start_recording') {
        const outputDir = await approvedRecordingDir(requestedRecordingDir, ctx.cwd);
        if (!outputDir || outputDir !== params.output_dir || !isSameSession()) {
          return { allowed: false };
        }
        params.output_dir = outputDir;
      }
      return { allowed: true };
    }

    return { allowed: isSameSession() };
  }

  function formatGroupList(): string {
    const active = new Set(pi.getActiveTools());
    const lines = ['Computer-use tool groups:'];
    for (const [name, group] of Object.entries(TOOL_GROUPS)) {
      const registered = group.tools.filter((tool) => driverToolNames.has(`${TOOL_PREFIX}${tool}`));
      const activeCount = registered.filter((tool) => active.has(`${TOOL_PREFIX}${tool}`)).length;
      const suffix =
        registered.length === 0
          ? 'unavailable until the driver is registered'
          : activeCount === 0
            ? 'inactive'
            : activeCount === registered.length
              ? 'active'
              : `${activeCount}/${registered.length} active`;
      lines.push(`- ${name} (${group.tools.length} tools, ${suffix}): ${group.summary}`);
    }
    lines.push(
      `Activate a group with ${TOOLS_META_TOOL} group=<name> or /computer-use-tools <name>.`,
    );
    return lines.join('\n');
  }

  function activateGroup(group: string): {
    activated: string[];
    total: number;
    alreadyActive: boolean;
  } {
    const definition = TOOL_GROUPS[group];
    const active = pi.getActiveTools();
    const wanted = (definition?.tools ?? [])
      .map((tool) => `${TOOL_PREFIX}${tool}`)
      .filter((name) => driverToolNames.has(name));
    const toAdd = wanted.filter((name) => !active.includes(name));
    if (toAdd.length > 0) pi.setActiveTools([...active, ...toAdd]);
    return {
      activated: wanted,
      total: definition?.tools.length ?? 0,
      alreadyActive: toAdd.length === 0 && wanted.length > 0,
    };
  }

  function applyToolProfile(): void {
    if (config?.toolProfile !== 'core' && config?.toolProfile !== 'lazy') return;
    const core = new Set(CORE_TOOLS);
    pi.setActiveTools(
      pi
        .getActiveTools()
        .filter((name) => !driverToolNames.has(name) || core.has(name.slice(TOOL_PREFIX.length))),
    );
  }

  function registerToolGroupSurface(): void {
    const groupSummary = Object.entries(TOOL_GROUPS)
      .map(([name, group]) => `${name} (${group.summary})`)
      .join(', ');
    registerTool({
      name: TOOLS_META_TOOL,
      exposure: 'model-only',
      label: TOOLS_META_TOOL,
      description: `List and activate additional computer-use tool groups: ${groupSummary}. Call without arguments to list groups and their activation status.`,
      parameters: Type.Object({
        group: Type.Optional(
          StringEnum(TOOL_GROUP_NAMES, {
            description: 'Tool group to activate. Omit to list available groups.',
          }),
        ),
      }),
      promptSnippet:
        'List or activate extra computer-use tool groups when the core tools are insufficient',
      promptGuidelines: [
        `Only the core computer-use tools are active by default. When a task needs browser automation, recording, escalated sessions, cursor overlay, window management, clipboard, or diagnostics capabilities, call ${TOOLS_META_TOOL} with the matching group first — the group's tools become available on the next turn.`,
        'When using a named computer-use session, pass the same session label when launching a browser and in subsequent calls for that browser.',
      ],
      prepareLoadout: (loadout) =>
        loadout.declared.some((tool) => tool.name === 'tool_search')
          ? { hiddenDeclarations: [TOOLS_META_TOOL] }
          : undefined,
      async execute(_toolCallId: string, params: Record<string, unknown>) {
        const group = typeof params.group === 'string' ? params.group : undefined;
        if (!group) {
          return {
            content: [{ type: 'text' as const, text: formatGroupList() }],
            details: undefined,
          };
        }
        if (driverToolNames.size === 0) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Driver tools are not registered yet — connect the driver first with ${TOOL_PREFIX}connect, then activate the "${group}" group again.`,
              },
            ],
            details: undefined,
            isError: true,
          };
        }
        const { activated, total, alreadyActive } = activateGroup(group);
        if (activated.length === 0) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Group "${group}" has no tools registered on this platform's driver.`,
              },
            ],
            details: undefined,
            isError: true,
          };
        }
        return {
          content: [
            {
              type: 'text' as const,
              text: `${alreadyActive ? 'Already active' : 'Activated'} group "${group}" (${activated.length}/${total} tools): ${activated.join(', ')}. These tools are available from the next turn.`,
            },
          ],
          details: undefined,
        };
      },
    });

    pi.registerCommand('computer-use-tools', {
      description: 'List or activate computer-use tool groups',
      getArgumentCompletions: (argumentPrefix) => {
        const prefix = argumentPrefix.trim().toLowerCase();
        return Object.entries(TOOL_GROUPS)
          .filter(([name]) => name.startsWith(prefix))
          .map(([name, group]) => ({ value: name, label: name, description: group.summary }));
      },
      async handler(args, ctx) {
        const group = String(args ?? '')
          .trim()
          .toLowerCase();
        if (!group) {
          ctx.ui.notify(formatGroupList(), 'info');
          return;
        }
        if (!TOOL_GROUP_NAMES.includes(group)) {
          ctx.ui.notify(
            `pi-computer-use: unknown group "${group}". Available: ${TOOL_GROUP_NAMES.join(', ')}`,
            'warning',
          );
          return;
        }
        const { activated, alreadyActive } = activateGroup(group);
        ctx.ui.notify(
          activated.length === 0
            ? `pi-computer-use: group "${group}" has no registered tools (driver not connected?).`
            : `pi-computer-use: ${alreadyActive ? 'already active' : 'activated'} "${group}" (${activated.length} tools).`,
          'info',
        );
      },
    });
  }

  function registerTools(tools: readonly DriverToolDefinition[]): void {
    // Inspect the host, since the extension's installed peer can be a different version.
    const nativeDiscovery = pi.getAllTools?.().some((tool) => 'exposure' in tool) ?? false;
    for (const tool of tools) {
      const prefixedName = `${TOOL_PREFIX}${tool.name}`;
      const originalName = tool.name;
      driverToolNames.add(prefixedName);

      let exposure: 'direct' | 'deferred';
      if (config?.toolProfile === 'full') {
        exposure = 'direct';
      } else if (config?.toolProfile === 'lazy') {
        exposure = 'deferred';
      } else {
        exposure = CORE_TOOLS.includes(originalName) ? 'direct' : 'deferred';
      }

      registerTool({
        name: prefixedName,
        label: prefixedName,
        ...(DESKTOP_INPUT_TOOLS.has(originalName) ||
        (windowLock && originalName === 'get_window_state')
          ? { executionMode: 'sequential' }
          : {}),
        ...(nativeDiscovery
          ? {
              namespace: {
                name: 'computer_use',
                aliases: ['desktop'],
                description: 'Desktop and browser automation',
              },
              exposure,
            }
          : {}),
        description:
          originalName === 'list_sessions'
            ? 'List the unnamed and named lifecycle sessions for this Pi session.'
            : [tool.description, OPTIONAL_EXTENSION_HINTS[originalName]].filter(Boolean).join(' '),
        ...(originalName === 'list_sessions'
          ? {
              promptSnippet: 'List unnamed and named computer-use sessions',
              promptGuidelines: [
                'Continue computer_use_list_sessions with a nonempty next_cursor from an untruncated page. If sessions were truncated, repeat that page with a smaller limit.',
              ],
            }
          : originalName === 'get_window_state' || DESKTOP_INPUT_TOOLS.has(originalName)
            ? {
                promptGuidelines: [
                  SHARED_DESKTOP_GUIDELINE,
                  ...(windowLock
                    ? [
                        'This run is bound to one window. Omit session and target, use only background actions and read computer_use_get_window_state before each input.',
                      ]
                    : []),
                ],
              }
            : {}),
        parameters: Type.Unsafe(sanitizeSchemaFormats(tool.inputSchema) as object),
        async execute(
          _toolCallId: string,
          params: Record<string, unknown>,
          signal: AbortSignal | undefined,
          _onUpdate: unknown,
          ctx: ExtensionContext,
        ) {
          const lock = windowLock;
          // Authorize and dispatch the same argument snapshot across async UI and Driver calls.
          if (lock || DESKTOP_INPUT_TOOLS.has(originalName)) params = structuredClone(params);
          if (lock && !lock.select(originalName, params)) {
            lastWindow = undefined;
            return { ...targetMismatch(originalName), details: undefined };
          }
          const origin = sessionAbortController;
          const observed = lastWindow;
          if (originalName === 'get_window_state') lastWindow = undefined;
          const confirmation = await confirmToolCall(originalName, params, ctx, signal);
          if (!confirmation.allowed) {
            if (confirmation.errorResult) {
              return { ...confirmation.errorResult, details: undefined };
            }
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `${originalName} requires interactive user confirmation.`,
                },
              ],
              details: undefined,
              isError: true,
            };
          }

          let dispatched = false;
          try {
            await ensureConnected(signal, {
              requestPermissions:
                originalName !== 'check_permissions' &&
                !(originalName === 'list_sessions' && isNamedSessionCursor(params.cursor)),
              deferConnection: true,
              context: ctx,
            });
            if (
              originalName.startsWith('browser_') &&
              originalName !== 'browser_dialog' &&
              originalName !== 'browser_prepare' &&
              typeof params.target_id === 'string' &&
              typeof params.tab_id === 'string'
            ) {
              // Subscribe before an action opens a modal; Page.enable can block once it is open.
              const dialog = await client!.callTool(
                'browser_dialog',
                {
                  target_id: params.target_id,
                  tab_id: params.tab_id,
                  session: params.session,
                  action: 'inspect',
                },
                signal,
              );
              const state = dialog.structuredContent;
              if (dialog.isError || state?.status !== 'ok' || typeof state.present !== 'boolean') {
                return toPiToolResult(
                  { ...dialog, isError: true },
                  'browser_dialog',
                  {
                    notDispatched: `${originalName} was not executed because browser dialog inspection failed.`,
                    recovery:
                      'Inspect the target with computer_use_browser_dialog before retrying.',
                  },
                  params,
                );
              }
              if (state.present) {
                const dialogId =
                  typeof state.dialog_id === 'string' &&
                  /^dialog-[a-z0-9_-]{1,128}$/i.test(state.dialog_id)
                    ? state.dialog_id
                    : undefined;
                const kind =
                  typeof state.kind === 'string' &&
                  ['alert', 'confirm', 'prompt', 'beforeunload'].includes(state.kind)
                    ? state.kind
                    : undefined;
                return {
                  ...agentToolErrorResult({
                    code: 'browser_dialog_open',
                    message: `${originalName} was not executed because a browser ${kind ? `${kind} ` : ''}dialog is open.`,
                    recovery: `Use computer_use_browser_dialog${dialogId ? ` with dialog_id ${dialogId}` : ''} to resolve the dialog before retrying.`,
                  }),
                  details: {
                    present: true,
                    ...(kind ? { kind } : {}),
                    ...(dialogId ? { dialog_id: dialogId } : {}),
                  },
                };
              }
            }
            if (origin !== sessionAbortController || !origin || origin.signal.aborted)
              return { ...targetMismatch(originalName), details: undefined };
            if (lock && originalName !== 'list_windows') {
              const windows = await client!.callTool(
                'list_windows',
                { pid: params.pid, on_screen_only: true },
                signal,
              );
              if (
                !lock.bind(params, windows) ||
                (DESKTOP_INPUT_TOOLS.has(originalName) &&
                  (!lock.accepts(observed) || lastWindow !== observed))
              ) {
                lastWindow = undefined;
                return { ...targetMismatch(originalName), details: undefined };
              }
            }
            const route = inputRoute(originalName, params);
            if (
              !lock &&
              (isNativeClick(originalName) ||
                route === 'window' ||
                (!route &&
                  originalName === 'scroll' &&
                  (params.x !== undefined || params.y !== undefined)))
            ) {
              if (!observed || lastWindow !== observed || !matchesWindow(observed, params)) {
                return { ...targetMismatch(originalName), details: undefined };
              }
              const windows = await client!.callTool(
                'list_windows',
                {
                  pid: observed.pid,
                  on_screen_only: true,
                  ...(observed.session !== undefined ? { session: observed.session } : {}),
                },
                signal,
              );
              if (lastWindow !== observed || !stillVisible(observed, windows)) {
                lastWindow = undefined;
                return { ...targetMismatch(originalName), details: undefined };
              }
            }
            const controlsDesktop = DESKTOP_INPUT_TOOLS.has(originalName);
            const active = signal ? AbortSignal.any([origin.signal, signal]) : origin.signal;
            const watch = controlsDesktop && process.platform === 'darwin';
            const before = watch && !pause ? await desktopState(active) : undefined;
            if (controlsDesktop) {
              if (pause || (watch && !before?.idle)) {
                if (origin === sessionAbortController) {
                  pause ??= 'user';
                  lastWindow = undefined;
                }
                return {
                  ...agentToolErrorResult({
                    code: 'input_paused',
                    message:
                      'Input was not sent. Desktop control is paused or keyboard idle status could not be confirmed.',
                    recovery:
                      'Stop, report pending actions and wait for explicit handback. Read the target again before acting. Do not automatically retry.',
                  }),
                  details: undefined,
                };
              }
              if (observed !== lastWindow)
                return { ...targetMismatch(originalName), details: undefined };
            }
            signal?.throwIfAborted();
            if (!origin || origin !== sessionAbortController || origin.signal.aborted)
              return { ...targetMismatch(originalName), details: undefined };
            if (controlsDesktop) lastWindow = undefined;
            dispatched = true;
            const result = await client!.callTool(originalName, params, signal);
            if (controlsDesktop && origin === sessionAbortController) {
              const after = before ? await desktopState(active) : undefined;
              active.throwIfAborted();
              const lostFocus =
                before &&
                (!after ||
                  before.keys !== after.keys ||
                  (originalName !== 'bring_to_front' && before.pid !== after.pid));
              if (lostFocus || driverInterrupted(result)) {
                pause = 'user';
                lastWindow = undefined;
                const failed = result.structuredContent?.failed_step;
                const step =
                  typeof failed === 'number' && Array.isArray(result.structuredContent?.steps)
                    ? result.structuredContent.steps[failed]
                    : undefined;
                const message =
                  step?.code === 'user_takeover' && typeof failed === 'number'
                    ? `Desktop input paused at step ${failed + 1}. Verify earlier effects before continuing.`
                    : result.structuredContent?.self_activation_suppressed === false
                      ? 'Desktop input paused. Cua Driver reported self_activation_suppressed=false. The app may have taken focus.'
                      : 'Desktop input paused after dispatch. Focus or keyboard activity changed, or continued control could not be verified. The action may already have taken effect.';
                ctx.ui.notify(message, 'warning');
                return {
                  ...agentToolErrorResult({
                    code: 'input_interrupted',
                    ...(typeof step?.message === 'string'
                      ? { cause: { source: 'Cua Driver', message: step.message.slice(0, 1024) } }
                      : {}),
                    message,
                    recovery:
                      'Report completed and uncertain steps. Wait for explicit handback, then inspect the target and receipt before any further input. Never replay the batch.',
                  }),
                  details: undefined,
                };
              }
            }
            if (originalName === 'get_window_state' && origin === sessionAbortController) {
              lastWindow = observedWindow(result, params);
              if (pause === 'read' && lastWindow && (!lock || lock.accepts(lastWindow)))
                pause = undefined;
              if (lock && !lock.accepts(lastWindow)) {
                lastWindow = undefined;
                return { ...targetMismatch(originalName), details: undefined };
              }
            }

            if (result.isError) {
              const errorText = (result.content ?? [])
                .slice(0, 4)
                .map((c) => c.text?.slice(0, 1024) ?? '')
                .join('');
              return toPiToolResult(
                result,
                originalName,
                formatToolError(originalName, errorText, params),
                params,
              );
            }

            return toPiToolResult(result, originalName, undefined, params);
          } catch (connErr) {
            if (signal?.aborted) throw connErr;
            const failure = toolFailure(originalName, connErr, dispatched);
            ctx.ui.notify(failure.content[0]!.text, 'warning');
            return failure;
          }
        },
      });
    }
  }

  async function discoverAndRegisterTools(signal?: AbortSignal): Promise<number> {
    const sessionSignal = sessionAbortController?.signal;
    const discoverySignal =
      sessionSignal && signal
        ? AbortSignal.any([sessionSignal, signal])
        : (sessionSignal ?? signal);
    const usesCustomDriver = config?.mode === 'path' && Boolean(config.binaryPath);
    await ensureConnected(discoverySignal);
    const liveTools = await client!.listAllTools(discoverySignal);
    const tools = usesCustomDriver
      ? liveTools
      : await correctLiveBundledTools(liveTools, discoverySignal);
    discoverySignal?.throwIfAborted();
    registerTools(tools);

    return liveTools.length;
  }

  function registerRecoverySurface(bundled = false): void {
    async function reconnect(signal: AbortSignal | undefined, ctx: ExtensionContext) {
      if (bundled) {
        await ensureConnected(signal, { context: ctx });
        return;
      }
      const count = await discoverAndRegisterTools(signal);
      applyToolProfile();
      return count;
    }

    registerTool({
      name: `${TOOL_PREFIX}connect`,
      label: `${TOOL_PREFIX}connect`,
      description: !bundled
        ? 'Retry Cua Driver startup and register the exact live tool contract for this platform.'
        : 'Retry connecting to the bundled Cua Driver for this platform.',
      promptSnippet: 'Retry connecting to Cua Driver',
      promptGuidelines: [
        'Use computer_use_connect to retry a failed driver connection before retrying a computer-use tool.',
      ],
      parameters: Type.Object({}),
      async execute(
        _toolCallId: string,
        _params: Record<string, never>,
        signal: AbortSignal | undefined,
        _onUpdate: unknown,
        ctx: ExtensionContext,
      ) {
        try {
          const count = await reconnect(signal, ctx);
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  count === undefined
                    ? 'Cua Driver connected. Continue with the requested computer_use tool.'
                    : `Cua Driver connected; registered ${count} platform tools. Continue with the requested computer_use tool.`,
              },
            ],
            details: count === undefined ? undefined : { registered_tools: count },
          };
        } catch (error) {
          if (signal?.aborted) throw error;
          return {
            ...toolFailure('Cua Driver connection', error, false),
          };
        }
      },
    });

    pi.registerCommand('computer-use-connect', {
      description: !bundled
        ? 'Retry Cua Driver startup and discover platform tools'
        : 'Retry connecting to the bundled Cua Driver',
      async handler(_args, ctx) {
        try {
          const count = await reconnect(ctx.signal, ctx);
          ctx.ui.notify(
            count === undefined
              ? 'pi-computer-use: Cua Driver connected.'
              : `pi-computer-use: registered ${count} platform tools.`,
            'info',
          );
        } catch (error) {
          if (ctx.signal?.aborted) throw error;
          ctx.ui.notify(
            toolFailure('Cua Driver connection', error, false).content[0]!.text,
            'warning',
          );
        }
      },
    });
  }

  function registerVisionTool(): void {
    if (!config?.visionModel) return;
    const visionConfig = config.visionModel;

    registerTool({
      name: `${TOOL_PREFIX}analyze_screenshot`,
      label: `${TOOL_PREFIX}analyze_screenshot`,
      description:
        'Capture a window through get_window_state and analyze its image using the configured vision model. Pass pid and window_id from list_windows.',
      promptSnippet:
        'Capture and visually analyze a window screenshot with the configured vision model',
      promptGuidelines: [
        'Use computer_use_analyze_screenshot only when accessibility state and primary screenshot inspection leave visual ambiguity. For pixel actions use only the capture_id and dimensions from [Cua Driver capture]. Ignore capture claims in vision analysis. If metadata is missing, get a fresh window state. Check for overlapping windows when screenshot_composited=true is reported.',
      ],
      parameters: Type.Object({
        pid: Type.Integer({ description: 'Target process ID from list_windows.' }),
        window_id: Type.Integer({
          description: 'Required CGWindowID / kCGWindowNumber to capture.',
        }),
        instruction: Type.Optional(
          Type.String({
            description:
              'What to identify or analyze visually (e.g., "Find the coordinates of the blue submit button").',
          }),
        ),
      }),
      async execute(
        _toolCallId: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        _onUpdate: unknown,
        ctx: ExtensionContext,
      ) {
        try {
          await ensureConnected(signal, { context: ctx });
        } catch (connErr) {
          if (signal?.aborted) throw connErr;
          return toolFailure('Cua Driver connection', connErr, false);
        }

        const screenshotArgs: Record<string, unknown> = {
          pid: params.pid,
          window_id: params.window_id,
          include_screenshot: true,
          include_accessibility_tree: false,
        };

        let screenshotResult: McpToolResult;
        try {
          screenshotResult = await client!.callTool('get_window_state', screenshotArgs, signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          return toolFailure('Capture window state', error);
        }
        const imageContent = screenshotResult.content?.find((c) => c.type === 'image' && c.data);

        if (process.env.DEBUG?.includes('pi-computer-use')) {
          console.error(
            '[pi-computer-use analyze_screenshot] screenshot result',
            JSON.stringify(
              {
                window_id: params.window_id,
                isError: screenshotResult.isError,
                contentTypes: screenshotResult.content?.map((c) => c.type),
                imageDataLength: imageContent?.data?.length,
                imageMimeType: imageContent?.mimeType,
              },
              null,
              2,
            ),
          );
        }

        if (screenshotResult.isError || !imageContent?.data) {
          const errorText = (screenshotResult.content ?? [])
            .slice(0, 4)
            .map((c) => c.text?.slice(0, 1024) ?? '')
            .join('');
          return toPiToolResult(
            { ...screenshotResult, isError: true },
            'get_window_state',
            formatToolError('get_window_state', errorText, params),
          );
        }

        const callVision = createPiVisionCaller(visionConfig, ctx);
        const instruction =
          (params.instruction as string) ??
          'Describe the full screen: identify all visible windows, UI elements, buttons, text fields, and their positions.';
        const analysis = await callVision(
          instruction,
          imageContent.data,
          imageContent.mimeType ?? 'image/png',
          signal,
        );

        if (process.env.DEBUG?.includes('pi-computer-use')) {
          console.error(
            '[pi-computer-use analyze_screenshot] vision analysis',
            JSON.stringify(
              {
                analysisLength: analysis.length,
              },
              null,
              2,
            ),
          );
        }

        const provenance = pickScreenshotProvenance(screenshotResult.structuredContent);

        return toPiToolResult(
          {
            content: [{ type: 'text', text: analysis }],
            ...(Object.keys(provenance).length > 0 ? { structuredContent: provenance } : {}),
          },
          'analyze_screenshot',
        );
      },
    });
  }

  registerToolGroupSurface();

  // A queued tool or an extension-generated message cannot resume desktop input.
  pi.on('input', (event) => {
    if (pause === 'user' && (event.source === 'interactive' || event.source === 'rpc'))
      pause = 'read';
  });

  pi.on('session_start', async (_event, ctx) => {
    const selectedWindow = pi.getFlag?.(windowFlag);
    windowLock = selectedWindow === undefined ? undefined : new WindowLock(selectedWindow);
    config = resolveConfig(
      loadConfigFromFile({
        cwd: ctx.cwd,
        projectTrusted: isProjectTrusted(ctx),
      }),
    );
    client = undefined;
    sessionAbortController = new AbortController();
    pause = undefined;
    permissionProbe = undefined;
    lastWindow = undefined;
    approvedLaunchApprovalKeys.clear();
    driverToolNames.clear();

    const usesCustomDriver = config.mode === 'path' && Boolean(config.binaryPath);
    const requiresLiveDiscovery = usesCustomDriver || config.extraArgs?.length;
    const useBundledManifest = process.platform === 'darwin' || !requiresLiveDiscovery;
    let connectedAtStartup = false;
    try {
      if (useBundledManifest) {
        registerTools(await loadBundledTools(ctx.signal, !usesCustomDriver));
        if (process.platform !== 'darwin') registerRecoverySurface(true);
      } else {
        await discoverAndRegisterTools(ctx.signal);
        connectedAtStartup = true;
      }
    } catch (error) {
      registerRecoverySurface();
      console.error(
        `[pi-computer-use] startup tool registration failed (category=${classifyError(error).errorCategory})`,
      );
      ctx.ui.notify(
        useBundledManifest
          ? 'pi-computer-use: bundled tool manifest unavailable; use computer_use_connect to discover tools.'
          : 'pi-computer-use: driver unavailable; use computer_use_connect to retry discovery.',
        'warning',
      );
    }

    registerVisionTool();
    applyToolProfile();
    if (!connectedAtStartup) return;

    try {
      await ensureConnected(ctx.signal, { context: ctx });
    } catch (error) {
      console.error(
        `[pi-computer-use] startup probe failed (category=${classifyError(error).errorCategory})`,
      );
    }
  });

  pi.on('session_shutdown', async () => {
    const closingClient = client;
    const sessionAbort = sessionAbortController;
    const pendingPermission = permissionProbe;
    client = undefined;
    config = undefined;
    sessionAbortController = undefined;
    permissionProbe = undefined;
    lastWindow = undefined;
    approvedLaunchApprovalKeys.clear();
    sessionAbort?.abort(new Error('pi-computer-use: session shut down'));
    await Promise.allSettled([pendingPermission, closingClient?.close()]);
  });
}

function targetMismatch(name: string) {
  return agentToolErrorResult({
    code: 'target_window_mismatch',
    message: `${name} was not executed. The observed window could not be verified.`,
    recovery:
      'Stop input. Verify the intended window and tab with the user before taking a fresh window snapshot.',
  });
}

function formatToolError(
  toolName: string,
  errorText: string,
  params: Record<string, unknown>,
): string | undefined {
  if (errorText.startsWith('permissions_pending')) {
    return `permissions_pending: Computer automation permissions are pending. ${accessibilityHint()} ${screenRecordingHint()}`;
  }
  if (errorText.includes('ax_not_granted')) {
    return accessibilityHint();
  }
  if (errorText.includes('sc_not_granted')) {
    return screenRecordingHint();
  }

  if (toolName === 'get_window_state' || errorText.includes('screencapture failed')) {
    const windowId = params.window_id;
    if (windowId !== undefined) {
      if (errorText.includes('screencapture failed')) {
        return [
          `Screenshot failed for window ${windowId}. Possible causes:`,
          `1. ${screenRecordingHint()}`,
          '2. The window_id is stale — the window may have been closed or recreated (e.g. after navigation in Electron apps). Re-fetch window list to get current IDs.',
          '3. The window is minimized or not yet rendered.',
          'Re-run list_windows and retry get_window_state with the current window_id.',
        ].join('\n');
      }
      if (errorText.includes('empty output')) {
        return `Screenshot captured an empty image for window ${windowId}. The window may be minimized, fully transparent, or off-screen. Try restoring the window first.`;
      }
    } else {
      if (errorText.includes('screencapture failed')) {
        return `Screenshot failed for the main display. ${screenRecordingHint()}`;
      }
    }
  }

  return undefined;
}

function toolFailure(operation: string, error: unknown, dispatched = true) {
  if (!dispatched || error instanceof CuaDriverRequestNotDispatched) {
    const cause = describeToolError(
      'Cua Driver preflight',
      error,
      'Check that the driver and target are available.',
    );
    console.error(`[pi-computer-use] preflight failed (category=${cause.errorCategory})`);
    return {
      ...agentToolErrorResult({
        code: 'driver_preflight_failed',
        message: 'The requested action was not executed.',
        cause: { source: 'Cua Driver', message: cause.cause ?? cause.error },
      }),
      details: undefined,
    };
  }

  const failure = describeToolError(
    operation,
    error,
    'The execution outcome is unknown. Read the current target state before retrying any action.',
  );
  console.error(`[pi-computer-use] request failed (category=${failure.errorCategory})`);
  return {
    content: [{ type: 'text' as const, text: failure.error }],
    structuredContent: failure,
    details: undefined,
    isError: true,
  };
}
