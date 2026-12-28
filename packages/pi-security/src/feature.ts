import type {
  FeatureContext,
  FeatureEvents,
  JsonObject,
  JsonValue,
  RuntimeRequestContext,
  ToolCallRequest,
  ToolSource,
} from '@amaster.ai/pi-shared';
import { agentToolErrorResult, type FeatureHost } from '@amaster.ai/pi-shared';
import {
  isProjectTrusted,
  loadPiSettingsAsync,
  resolveConfigDir,
} from '@amaster.ai/pi-shared/settings';
import {
  canonicalizeSecurityPath,
  type SecurityAuditEvent,
  type SecurityConfig,
  type SecurityDecision,
  type SecurityEvaluationResult,
  SecurityGate,
  securityEvaluationDetails,
} from './gate.js';
import { loadFilePoliciesAsync } from './policy-loader.js';
import { refreshConfiguration } from './refresh.js';

const SETTINGS_KEY = 'pi-security';
const EXTENSION_STATUS_KEY = 'pi-security';
const DEFAULT_PROFILE = 'auto-review';
const DEFAULT_AUDIT_LIMIT = 200;
const PATH_ARGUMENT_KEYS = new Set([
  'path',
  'paths',
  'file',
  'files',
  'source',
  'destination',
  'target',
  'file_path',
  'file_paths',
  'cwd',
  'output_dir',
  'directory',
  'directories',
  'image',
  'images',
  'image_path',
  'firstFrame',
  'lastFrame',
  'referenceImages',
]);
const CAMEL_CASE_PATH_ARGUMENT_KEY = /(?:Path|Paths|Dir|Directory|Directories)$/;

export type PiSecurityExtensionConfig = {
  enabled?: boolean;
  profile?: string;
  security?: SecurityConfig;
  auditLimit?: number;
  approvals?: {
    allowSessionGrants?: boolean;
  };
};

export type PiSecuritySessionGrant = {
  signature: string;
};

export type PiSecurityExtensionState = {
  config: ResolvedPiSecurityExtensionConfig;
  auditLog: SecurityAuditEvent[];
  grants: PiSecuritySessionGrant[];
  settingsBacked?: boolean;
  getAgentDir?: () => string;
  projectTrusted?: boolean;
};

export type ResolvedPiSecurityExtensionConfig = {
  enabled: boolean;
  profile: string;
  security?: SecurityConfig;
  auditLimit: number;
  allowSessionGrants: boolean;
};

export function registerFeature(host: FeatureHost, getAgentDir = () => resolveConfigDir()): void {
  const state: PiSecurityExtensionState = {
    config: resolvePiSecurityConfig(),
    auditLog: [],
    grants: [],
    settingsBacked: true,
    getAgentDir,
  };

  host.listen('session_start', async (_event, ctx) => {
    state.auditLog = [];
    state.grants = [];
    delete state.projectTrusted;
    state.config = resolvePiSecurityConfig();
    const trusted = isProjectTrusted(ctx);
    try {
      const configDir = getAgentDir();
      const config = await refreshConfiguration(
        (signal) =>
          loadPiSettingsAsync<PiSecurityExtensionConfig>(SETTINGS_KEY, {
            cwd: ctx.cwd,
            configDir,
            projectTrusted: trusted && isProjectTrusted(ctx),
            signal,
          }),
        ctx.signal,
        JSON.stringify(['startup', ctx.cwd, configDir, trusted]),
      );
      ctx.signal?.throwIfAborted();
      state.config = resolvePiSecurityConfig(config);
    } catch {
      console.error('[pi-security] unable to load security settings');
      ctx.ui.setStatus(EXTENSION_STATUS_KEY, 'security: configuration invalid');
      return;
    }
    ctx.ui.setStatus(
      EXTENSION_STATUS_KEY,
      state.config.enabled ? `security: ${state.config.profile}` : 'security: disabled',
    );
  });

  host.listen('session_shutdown', async (_event, ctx) => {
    ctx.ui.setStatus(EXTENSION_STATUS_KEY, undefined);
    state.auditLog = [];
    state.grants = [];
  });

  host.listen('tool_call', async (event, ctx) => authorizePiToolCall(event, ctx, state));
  host.listen('user_bash', async (event, ctx) => authorizeUserBash(event, ctx, state));

  host.command('pi-security-status', {
    description: 'Show Pi security policy status.',
    handler: async (_args, ctx) => {
      ctx.ui.notify(formatSecurityStatus(state), 'info');
    },
  });

  host.command('pi-security-audit', {
    description: 'Show recent Pi security authorization decisions.',
    handler: async (args, ctx) => {
      ctx.ui.notify(formatAuditLog(state, parseAuditLimit(args)), 'info');
    },
  });

  host.command('pi-security-reset', {
    description: 'Clear in-session Pi security approval grants.',
    handler: async (_args, ctx) => {
      state.grants = [];
      ctx.ui.notify('Pi security session grants cleared.', 'info');
    },
  });
}

export async function authorizePiToolCall(
  event: FeatureEvents['tool_call'],
  ctx: FeatureContext,
  state: PiSecurityExtensionState,
) {
  const decision = await authorizeCurrentCall(ctx, state, toolCallFromPiEvent(event));
  if (decision?.kind === 'deny' || decision?.kind === 'ask') {
    const result = agentToolErrorResult({
      code: 'tool_call_blocked',
      message: `The tool did not execute. ${decision.reason}`,
    });
    return { block: true, reason: result.content[0]!.text };
  }
  return undefined;
}

export async function authorizeUserBash(
  event: FeatureEvents['user_bash'],
  ctx: FeatureContext,
  state: PiSecurityExtensionState,
) {
  const toolCall: ToolCallRequest = {
    id: 'user-bash',
    name: 'bash',
    source: 'builtin',
    args: {
      command: event.command,
      cwd: event.cwd,
      excludeFromContext: event.excludeFromContext,
    },
  };
  const decision = await authorizeCurrentCall(ctx, state, toolCall);
  if (decision?.kind === 'deny' || decision?.kind === 'ask') {
    return {
      result: {
        output: decision.reason,
        exitCode: 1,
        cancelled: ctx.signal?.aborted === true,
        truncated: false,
      },
    };
  }
  return undefined;
}

async function authorizeCurrentCall(
  ctx: FeatureContext,
  state: PiSecurityExtensionState,
  toolCall: ToolCallRequest,
): Promise<SecurityDecision | undefined> {
  const trusted = isProjectTrusted(ctx);
  try {
    const snapshot = await createGate(ctx, state);
    ctx.signal?.throwIfAborted();
    const capturedTrust = trusted || snapshot.projectTrusted;
    if (capturedTrust && !isProjectTrusted(ctx))
      return { kind: 'deny', reason: 'Project trust was revoked during authorization.' };
    if (!snapshot.gate) return undefined;
    const evaluation = await snapshot.gate.authorize({
      request: requestFromContext(ctx),
      toolCall,
      workspaceDir: ctx.cwd,
    });
    ctx.signal?.throwIfAborted();
    if (capturedTrust && !isProjectTrusted(ctx))
      return { kind: 'deny', reason: 'Project trust was revoked during authorization.' };
    return evaluation.decision;
  } catch {
    console.error(
      '[pi-security] security configuration or authorization failed; execution blocked',
    );
    return {
      kind: 'deny',
      reason: 'Security configuration could not be loaded or evaluated; execution blocked.',
    };
  }
}

export function resolvePiSecurityConfig(
  config?: PiSecurityExtensionConfig,
): ResolvedPiSecurityExtensionConfig {
  const configuredAuditLimit = config?.auditLimit;
  const auditLimit =
    Number.isInteger(configuredAuditLimit) &&
    configuredAuditLimit !== undefined &&
    configuredAuditLimit > 0
      ? Math.min(configuredAuditLimit, 1_000)
      : DEFAULT_AUDIT_LIMIT;
  return {
    enabled: config?.enabled !== false,
    profile: config?.profile?.trim() || DEFAULT_PROFILE,
    ...(config?.security ? { security: config.security } : {}),
    auditLimit,
    allowSessionGrants: config?.approvals?.allowSessionGrants !== false,
  };
}

async function createGate(
  ctx: FeatureContext,
  state: PiSecurityExtensionState,
): Promise<{ gate: SecurityGate | undefined; projectTrusted: boolean }> {
  const initialConfig = state.config;
  const settingsBacked = state.settingsBacked;
  const requestedTrust = isProjectTrusted(ctx);
  const configDir = state.getAgentDir?.() ?? resolveConfigDir();
  const { config, filePolicies, trusted } = await refreshConfiguration(
    async (signal) => {
      const projectTrusted = requestedTrust && isProjectTrusted(ctx);
      const options = { cwd: ctx.cwd, configDir, projectTrusted, signal };
      let config = settingsBacked
        ? resolvePiSecurityConfig(
            await loadPiSettingsAsync<PiSecurityExtensionConfig>(SETTINGS_KEY, options),
          )
        : initialConfig;
      signal.throwIfAborted();
      let filePolicies = config.enabled ? await loadFilePoliciesAsync(options) : {};
      signal.throwIfAborted();
      let trusted = projectTrusted;
      if (projectTrusted && !isProjectTrusted(ctx)) {
        trusted = false;
        config = resolvePiSecurityConfig(
          await loadPiSettingsAsync<PiSecurityExtensionConfig>(SETTINGS_KEY, {
            ...options,
            projectTrusted: false,
          }),
        );
        signal.throwIfAborted();
        filePolicies = config.enabled
          ? await loadFilePoliciesAsync({ ...options, projectTrusted: false })
          : {};
      }
      signal.throwIfAborted();
      return { config, filePolicies, trusted };
    },
    ctx.signal,
    JSON.stringify([
      'authorization',
      ctx.cwd,
      configDir,
      requestedTrust,
      settingsBacked ? 'settings' : initialConfig,
    ]),
  );
  ctx.signal?.throwIfAborted();
  if (state.projectTrusted !== trusted || JSON.stringify(state.config) !== JSON.stringify(config))
    state.grants = [];
  state.config = config;
  state.projectTrusted = trusted;
  if (!config.enabled) return { gate: undefined, projectTrusted: trusted };
  const effectiveState = { ...state, config };
  return {
    projectTrusted: trusted,
    gate: new SecurityGate({
      profile: config.profile,
      ...(config.security ? { config: config.security } : {}),
      filePolicies,
      approvalHandler: async ({ toolCall, decision, evaluation }) =>
        resolveApproval(ctx, effectiveState, toolCall, decision, evaluation),
      auditSink: (event) => {
        state.auditLog.push(event);
        if (state.auditLog.length > state.config.auditLimit) {
          state.auditLog.splice(0, state.auditLog.length - state.config.auditLimit);
        }
      },
    }),
  };
}

async function resolveApproval(
  ctx: FeatureContext,
  state: PiSecurityExtensionState,
  toolCall: ToolCallRequest,
  decision: Extract<SecurityDecision, { kind: 'ask' }>,
  evaluation: SecurityEvaluationResult,
): Promise<SecurityDecision> {
  if (hasSessionGrant(ctx, state, toolCall, decision, evaluation)) {
    return { kind: 'allow', reason: `Allowed by in-session grant: ${decision.reason}` };
  }
  // A host may suspend a call and re-evaluate it after a signed-in reply.
  // A pending request is an ask in the audit log, never a simulated denial.
  const request = ctx.requestApproval;
  if (request) {
    const signature = grantSignature(ctx, toolCall, decision, evaluation);
    const choice = request(
      [decision.prompt ?? 'Approve tool call?', approvalMessage(toolCall, decision)].join('\n'),
      signature,
      state.config.allowSessionGrants,
    );
    if (!choice) return decision;
    if (choice === 'session' && state.config.allowSessionGrants) state.grants.push({ signature });
    return { kind: 'allow', reason: `Approved by user: ${decision.reason}` };
  }
  if (!ctx.hasUI) {
    return decision;
  }

  if (!state.config.allowSessionGrants) {
    const approved = await ctx.ui.confirm?.(
      decision.prompt ?? 'Approve tool call?',
      approvalMessage(toolCall, decision),
    );
    return approved
      ? { kind: 'allow', reason: `Approved by user: ${decision.reason}` }
      : denyByUser(decision);
  }

  const choice = await ctx.ui.select?.(
    `${decision.prompt ?? 'Approve tool call?'}\n${approvalMessage(toolCall, decision)}`,
    ['Allow once', 'Allow similar for this session', 'Deny'],
  );
  if (choice === 'Allow once') {
    return { kind: 'allow', reason: `Approved by user: ${decision.reason}` };
  }
  if (choice === 'Allow similar for this session') {
    state.grants.push({ signature: grantSignature(ctx, toolCall, decision, evaluation) });
    return { kind: 'allow', reason: `Approved by user with session grant: ${decision.reason}` };
  }
  return denyByUser(decision);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isScheduled(ctx: FeatureContext) {
  return ctx.inputPlugins?.includes('pi-task-scheduler') ?? false;
}

function requestFromContext(ctx: FeatureContext): RuntimeRequestContext {
  const sessionId = ctx.sessionManager.getSessionId();
  const model = ctx.model;
  return {
    sessionId,
    conversationId: sessionId,
    trigger: isScheduled(ctx) ? 'cron' : 'user',
    senderTrust: isScheduled(ctx) ? 'service' : 'owner',
    interactive: ctx.hasUI,
    model: {
      provider: stringFromRecord(model, 'provider') ?? 'pi',
      model: stringFromRecord(model, 'id') ?? stringFromRecord(model, 'name') ?? 'unknown',
    },
  };
}

function toolCallFromPiEvent(event: FeatureEvents['tool_call']): ToolCallRequest {
  return {
    id: event.toolCallId,
    name: event.toolName,
    source: toolSourceForPiTool(event.toolName),
    args: normalizeToolArgs(event.toolName, event.input),
  };
}

function toolSourceForPiTool(toolName: string): ToolSource {
  if (toolName.startsWith('mcp_') || toolName.startsWith('mcp__')) {
    return 'mcp';
  }
  if (['bash', 'write', 'edit', 'read', 'ls', 'grep', 'find'].includes(toolName)) {
    return 'builtin';
  }
  return 'runtime';
}

function normalizeToolArgs(toolName: string, input: Record<string, unknown>): JsonObject {
  const args = toJsonObject(input);
  if (toolName === 'bash' && typeof input.command === 'string') {
    return { ...args, command: input.command };
  }
  return args;
}

function toJsonObject(input: Record<string, unknown>): JsonObject {
  const result: JsonObject = {};
  for (const [key, value] of Object.entries(input)) {
    const jsonValue = toJsonValue(value);
    if (jsonValue !== undefined) {
      result[key] = jsonValue;
    }
  }
  return result;
}

function toJsonValue(value: unknown): JsonValue | undefined {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(toJsonValue).filter((item): item is JsonValue => item !== undefined);
  }
  if (isPlainObject(value)) {
    return toJsonObject(value);
  }
  return undefined;
}

function hasSessionGrant(
  ctx: FeatureContext,
  state: PiSecurityExtensionState,
  toolCall: ToolCallRequest,
  decision: Extract<SecurityDecision, { kind: 'ask' }>,
  evaluation: SecurityEvaluationResult,
): boolean {
  const signature = grantSignature(ctx, toolCall, decision, evaluation);
  return state.grants.some((grant) => grant.signature === signature);
}

function grantSignature(
  ctx: FeatureContext,
  toolCall: ToolCallRequest,
  decision: Extract<SecurityDecision, { kind: 'ask' }>,
  evaluation: SecurityEvaluationResult,
): string {
  const normalize = (value: JsonValue, key?: string): JsonValue => {
    if (
      typeof value === 'string' &&
      (PATH_ARGUMENT_KEYS.has(key ?? '') || CAMEL_CASE_PATH_ARGUMENT_KEY.test(key ?? ''))
    ) {
      return canonicalizeSecurityPath(ctx.cwd, value);
    }
    if (Array.isArray(value)) return value.map((item) => normalize(item, key));
    if (value && typeof value === 'object') {
      const sorted: JsonObject = {};
      for (const childKey of Object.keys(value).sort()) {
        const child = value[childKey];
        if (child !== undefined) sorted[childKey] = normalize(child, childKey);
      }
      return sorted;
    }
    return value;
  };
  return JSON.stringify({
    scheduled: isScheduled(ctx),
    tool: toolCall.name,
    source: toolCall.source,
    args: normalize(toolCall.args),
    resources: evaluation.resources.map((resource) => ({
      ...resource,
      ...(resource.kind === 'file' && resource.target
        ? { target: canonicalizeSecurityPath(ctx.cwd, resource.target) }
        : {}),
    })),
    risk: {
      level: evaluation.risk.level,
      reasons: [...evaluation.risk.reasons].sort(),
    },
    matchedRules: [...evaluation.matchedRuleIds].sort(),
    decision: {
      reason: decision.reason,
      ...(decision.prompt ? { prompt: decision.prompt } : {}),
    },
  });
}

function denyByUser(decision: Extract<SecurityDecision, { kind: 'ask' }>): SecurityDecision {
  return { kind: 'deny', reason: `User denied approval: ${decision.reason}` };
}

function approvalMessage(
  toolCall: ToolCallRequest,
  decision: Extract<SecurityDecision, { kind: 'ask' }>,
): string {
  const target = summarizeToolCall(toolCall);
  return target ? `${decision.reason}\n\n${target}` : decision.reason;
}

function summarizeToolCall(toolCall: ToolCallRequest): string {
  const command = stringArg(toolCall.args, 'command');
  if (command) {
    return command;
  }
  const filePath = stringArg(toolCall.args, 'path') ?? stringArg(toolCall.args, 'file_path');
  if (filePath) {
    return filePath;
  }
  return toolCall.name;
}

function formatSecurityStatus(state: PiSecurityExtensionState): string {
  return [
    `Pi security: ${state.config.enabled ? 'enabled' : 'disabled'}`,
    `Profile: ${state.config.profile}`,
    `Audit entries: ${state.auditLog.length}`,
    `Session grants: ${state.grants.length}`,
  ].join('\n');
}

function formatAuditLog(state: PiSecurityExtensionState, limit: number): string {
  if (state.auditLog.length === 0) {
    return 'Pi security audit log is empty.';
  }
  return state.auditLog
    .slice(-limit)
    .map((event) => {
      const details = securityEvaluationDetails(event);
      return `${event.createdAt} ${event.toolName} -> ${event.decision.kind} (${details.risk})`;
    })
    .join('\n');
}

function parseAuditLimit(args: string | undefined): number {
  const parsed = Number.parseInt((args ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 50) : 10;
}

function stringArg(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' ? value : undefined;
}

function stringFromRecord(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const actual = (value as Record<string, unknown>)[key];
  return typeof actual === 'string' ? actual : undefined;
}
