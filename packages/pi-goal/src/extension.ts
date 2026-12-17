import { describeToolError } from '@amaster.ai/pi-shared';
import { type ModelTelemetrySpan, resolveActiveTelemetrySpan } from '@amaster.ai/pi-shared/models';
import { isProjectTrusted } from '@amaster.ai/pi-shared/settings';
import {
  buildSessionContext,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import {
  loadSettings,
  type PiGoalConfig,
  type ResolvedGoalConfig,
  resolveConfig,
} from './config.js';
import { deriveCondition } from './derive.js';
import { evaluateCondition } from './evaluate.js';
import {
  type ActiveGoal,
  createGoalSnapshot,
  GOAL_SNAPSHOT_ENTRY,
  GoalState,
  isClearKeyword,
  MAX_CONDITION_LENGTH,
  parseGoalSnapshot,
} from './goal-state.js';
import type { GoalModelRegistry } from './llm.js';
import { buildActivationMessage, buildContinueMessage } from './prompts.js';
import { buildTranscript, buildTranscriptWithMeta } from './transcript.js';

const STATUS_KEY = 'pi-goal';

export type PiGoalExtensionConfig = PiGoalConfig;

/**
 * Dependencies for the goal engine — extracted so the engine is unit-testable
 * without a live ExtensionAPI.
 */
export interface GoalEngineDeps {
  state: GoalState;
  config: ResolvedGoalConfig;
  registry: GoalModelRegistry;
  sendUserMessage: (content: string) => void;
  notify: (message: string, level: 'info' | 'warning' | 'error') => void;
  setStatus: (text: string) => void;
  signal?: AbortSignal;
  telemetry?: ModelTelemetrySpan;
  /** Rough token accounting; defaults to a char-based estimate of the transcript. */
  estimateTokens?: (transcript: string) => number;
}

/**
 * Effective token ceiling for a goal: a budget saved with the goal remains a
 * hard cap even if current settings are removed or raised, and a stricter
 * current setting still applies.
 */
export function effectiveTokenBudget(
  goal: ActiveGoal | undefined,
  config: Pick<ResolvedGoalConfig, 'tokenBudget'>,
): number | undefined {
  const budgets = [goal?.tokenBudget, config.tokenBudget].filter(
    (budget): budget is number =>
      typeof budget === 'number' && Number.isFinite(budget) && budget > 0,
  );
  return budgets.length > 0 ? Math.min(...budgets) : undefined;
}

/**
 * Evaluate the active goal against the transcript and either stop (achieved /
 * impossible / limited) or inject a continuation message. Idempotent guard: the
 * caller must ensure only one invocation runs at a time (see extension wiring).
 */
export async function runGoalEngine(
  deps: GoalEngineDeps,
  messages: unknown[],
): Promise<
  'achieved' | 'impossible' | 'continued' | 'budget_limited' | 'iteration_limited' | 'skipped'
> {
  const { state, config, registry } = deps;
  const goal = state.get();
  if (!goal || goal.status !== 'active') return 'skipped';
  if (!config.model) return 'skipped'; // engine disabled without a model

  const { text: transcript, omitted } = buildTranscriptWithMeta(
    messages,
    config.transcriptMaxChars,
  );
  if (!transcript) return 'skipped';

  const verdict = await evaluateCondition({
    registry,
    modelConfig: config.model,
    condition: goal.condition,
    transcript,
    omittedCount: omitted,
    onError: (failure) => {
      deps.notify(`Goal evaluation unavailable: ${failure.error}`, 'warning');
      deps.setStatus(`${formatStatus(goal)} — evaluation unavailable (${failure.errorCategory})`);
    },
    ...(deps.signal ? { signal: deps.signal } : {}),
    ...(deps.telemetry ? { telemetry: deps.telemetry } : {}),
  });
  // Model unavailable / call failed: do nothing this round (degrade quietly).
  if (verdict === null) return 'skipped';

  if (verdict.impossible) {
    state.markImpossible(verdict.reason);
    deps.notify(`Goal deemed unreachable: ${verdict.reason}`, 'warning');
    deps.setStatus(formatStatus(state.get()));
    return 'impossible';
  }

  if (verdict.ok) {
    state.markAchieved(verdict.reason);
    deps.notify(`Goal achieved: ${verdict.reason}`, 'info');
    deps.setStatus(formatStatus(state.get()));
    return 'achieved';
  }

  // Not yet met — apply guards before continuing.
  const estimate = deps.estimateTokens ?? ((t: string) => Math.ceil(t.length / 4));
  const tokensUsed = goal.tokensUsed + estimate(transcript);
  state.recordIteration(verdict.reason, tokensUsed);
  const current = state.get();
  if (!current) return 'skipped';

  if (current.iterations >= config.maxIterations) {
    state.markIterationLimited(verdict.reason);
    deps.notify(
      `Goal paused after ${current.iterations} rounds (max reached). Last check: ${verdict.reason}`,
      'warning',
    );
    deps.setStatus(formatStatus(state.get()));
    return 'iteration_limited';
  }

  const effectiveBudget = effectiveTokenBudget(current, config);
  if (effectiveBudget !== undefined && tokensUsed >= effectiveBudget) {
    state.markBudgetLimited(verdict.reason);
    deps.notify(`Goal paused: token budget reached. Last check: ${verdict.reason}`, 'warning');
    deps.setStatus(formatStatus(state.get()));
    return 'budget_limited';
  }

  deps.setStatus(formatStatus(current));
  deps.sendUserMessage(buildContinueMessage(current.condition, verdict.reason));
  return 'continued';
}

export default function goalExtension(
  pi: ExtensionAPI,
  injectedConfig?: PiGoalExtensionConfig,
): void {
  const state = new GoalState();
  let config: ResolvedGoalConfig = resolveConfig(injectedConfig);
  let registry: GoalModelRegistry | undefined;
  let engineRunning = false;
  // Set when `--goal` was passed with an empty value: derivation is deferred to
  // the first before_agent_start, where the user's prompt is available. At
  // session_start there is no transcript yet, so deriving there yields nothing.
  let pendingDerive = false;

  pi.on('session_start', async (_event, ctx) => {
    state.release();
    pendingDerive = false;
    const fileConfig = loadSettings(ctx.cwd, isProjectTrusted(ctx));
    config = resolveConfig({ ...fileConfig, ...injectedConfig });
    registry = ctx.modelRegistry as unknown as GoalModelRegistry;
    ctx.ui.setStatus(STATUS_KEY, config.model ? 'goal: none' : 'goal: disabled (no model)');

    const sessionId = currentSessionId(ctx);
    const restored = sessionId ? restoreSavedGoal(ctx, sessionId) : undefined;

    // --goal <condition> flag: set the goal at startup (print mode can't dispatch
    // the /goal slash command, so the flag is the CLI entry point). An empty
    // string (bare --goal) defers derivation to before_agent_start, where the
    // user's prompt for the turn is available to derive from. An explicit flag
    // takes precedence over a persisted snapshot.
    const flagValue = pi.getFlag('goal');
    let flagHandled = false;
    if (typeof flagValue === 'string') {
      const condition = flagValue.trim();
      if (condition && !isClearKeyword(condition)) {
        flagHandled = true;
        setExplicitGoal(condition, ctx);
      } else if (!condition) {
        flagHandled = true;
        pendingDerive = true;
        state.release();
      } else {
        flagHandled = true;
        const existing = state.get();
        if (existing) {
          const wasCleared = existing.status === 'cleared';
          const cleared = state.clear();
          if (cleared && !wasCleared) {
            persistGoalSnapshot(ctx, cleared);
          }
          ctx.ui.setStatus(STATUS_KEY, config.model ? 'goal: none' : 'goal: disabled (no model)');
        } else {
          state.release();
        }
      }
    }

    if (restored && !flagHandled) {
      ctx.ui.setStatus(STATUS_KEY, formatStatus(restored));
      if (restored.status === 'active') {
        if (config.model) {
          ctx.ui.notify(`Goal restored: ${restored.condition}`, 'info');
          pi.sendUserMessage(buildActivationMessage(restored.condition));
        } else {
          ctx.ui.notify(
            'Goal restored, but no evaluator model is configured — auto-continuation is disabled.',
            'warning',
          );
        }
      }
    }
  });

  // First user prompt: if a --goal derivation is pending, derive the condition
  // now — event.prompt carries what the user wants this turn, which is the
  // signal to derive from. Fires once per prompt; we clear the flag after.
  pi.on('before_agent_start', async (event, ctx) => {
    if (!pendingDerive || event.messageType === 'custom') return;
    pendingDerive = false;
    // activate=false: the agent is about to run this prompt, so don't inject an
    // activation message (it would throw "already processing"). The run reaches
    // agent_end on its own, where the engine evaluates the goal.
    await deriveAndSet(ctx, event.prompt, false);
  });

  pi.on('agent_end', async (event, ctx) => {
    if (!state.isActive() || !config.model || !registry) return;
    if (engineRunning) return; // re-entrancy guard: our own sendUserMessage re-triggers agent_end
    const evt = event as unknown as { messages?: unknown[] };
    const messages = Array.isArray(evt.messages) ? evt.messages : [];

    engineRunning = true;
    try {
      const telemetry = resolveActiveTelemetrySpan(pi.events, {
        producer: 'pi-goal',
        operation: 'evaluate',
      });
      const outcome = await runGoalEngine(
        {
          state,
          config,
          registry,
          sendUserMessage: (content) => pi.sendUserMessage(content, { deliverAs: 'followUp' }),
          notify: (message, level) => ctx.ui.notify(message, level),
          setStatus: (text) => ctx.ui.setStatus(STATUS_KEY, text),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          ...(telemetry ? { telemetry } : {}),
        },
        messages,
      );
      if (outcome !== 'skipped') {
        persistGoalSnapshot(ctx);
      }
    } catch (err) {
      const failure = describeToolError('Goal engine', err);
      console.error(`[pi-goal] engine failed (category=${failure.errorCategory})`);
      ctx.ui.notify(
        failure.cause ? `${failure.error} Cause: ${failure.cause}` : failure.error,
        'warning',
      );
    } finally {
      engineRunning = false;
    }
  });

  pi.on('session_shutdown', async () => {
    // Release memory only; shutdown must not write a cleared snapshot.
    state.release();
    registry = undefined;
    pendingDerive = false;
  });

  pi.registerFlag('goal', {
    description:
      'Set a goal at startup — Pi keeps working until the condition is met. Pass a condition, or an empty string to derive one from context.',
    type: 'string',
  });

  pi.registerCommand('goal', {
    description:
      'Set a goal — Pi keeps working until the condition is met. Usage: /goal [<condition> | clear]. With no argument, derives a goal from the conversation.',
    getArgumentCompletions: (prefix: string) => {
      const options = ['clear'];
      const matches = options.filter((o) => o.startsWith(prefix.trim().toLowerCase()));
      return matches.map((o) => ({ label: o, value: o }));
    },
    handler: async (args: string, ctx: ExtensionContext) => {
      const arg = args.trim();

      // Clear
      if (isClearKeyword(arg)) {
        const cleared = state.clear();
        if (cleared) {
          persistGoalSnapshot(ctx, cleared);
        }
        ctx.ui.setStatus(STATUS_KEY, config.model ? 'goal: none' : 'goal: disabled (no model)');
        ctx.ui.notify(cleared ? `Goal cleared: ${cleared.condition}` : 'No goal was set.', 'info');
        return;
      }

      // Explicit condition
      if (arg) {
        setExplicitGoal(arg, ctx);
        return;
      }

      // No argument: show status if a goal exists, else derive
      const existing = state.get();
      if (existing && existing.status === 'active') {
        ctx.ui.notify(formatDetail(existing, effectiveTokenBudget(existing, config)), 'info');
        return;
      }

      // Interactive /goal with no arg: derive from the session's conversation
      // history (read from the session manager, the authoritative source).
      await deriveAndSet(ctx, '', true, readSessionMessages(ctx));
    },
  });

  /** Resolved conversation messages from the session, or [] if unavailable. */
  function readSessionMessages(ctx: ExtensionContext): unknown[] {
    try {
      const sm = ctx.sessionManager;
      if (!sm) return [];
      const context = buildSessionContext(sm.getEntries(), sm.getLeafId());
      return context.messages ?? [];
    } catch {
      return [];
    }
  }

  function setExplicitGoal(condition: string, ctx: ExtensionContext): void {
    if (condition.length > MAX_CONDITION_LENGTH) {
      ctx.ui.notify(`Goal condition is limited to ${MAX_CONDITION_LENGTH} characters.`, 'error');
      return;
    }
    try {
      const goal = state.set(condition, 'explicit', tokenBudgetOpts());
      persistGoalSnapshot(ctx);
      ctx.ui.setStatus(STATUS_KEY, formatStatus(goal));
      if (config.model) {
        pi.sendUserMessage(buildActivationMessage(goal.condition));
      } else {
        ctx.ui.notify(
          'Goal set, but no evaluator model is configured — auto-continuation is disabled.',
          'warning',
        );
      }
    } catch (err) {
      ctx.ui.notify(err instanceof Error ? err.message : 'Failed to set goal.', 'error');
    }
  }

  async function deriveAndSet(
    ctx: ExtensionContext,
    extraContext = '',
    activate = true,
    history: unknown[] = [],
  ): Promise<void> {
    if (!config.model || !registry) {
      ctx.ui.notify(
        'No evaluator model configured. Set `pi-goal.model` in settings, or use `/goal <condition>`.',
        'warning',
      );
      return;
    }
    ctx.ui.notify('Deriving a goal from the conversation…', 'info');
    // Fold the current turn's prompt (when derivation was triggered by --goal
    // before any turn has run) into the conversation history, so there is
    // always something to derive from even on a fresh session.
    const buffered = buildTranscript(history, config.transcriptMaxChars);
    const extra = extraContext.trim() ? `[user] ${extraContext.trim()}` : '';
    const transcript = [buffered, extra].filter(Boolean).join('\n\n');
    let derivationFailed = false;
    const condition = await deriveCondition({
      registry,
      modelConfig: config.model,
      transcript,
      onError: (failure) => {
        derivationFailed = true;
        ctx.ui.notify(failure.error, 'warning');
      },
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    if (!condition) {
      if (derivationFailed || ctx.signal?.aborted) return;
      ctx.ui.notify(
        'Could not derive a clear goal from the conversation. Try `/goal <condition>`.',
        'warning',
      );
      return;
    }

    if (config.requireConfirmForDerived && ctx.hasUI) {
      const approved = await ctx.ui.confirm(
        'Set this goal?',
        `Pi will keep working until:\n\n${condition}`,
      );
      if (!approved) {
        ctx.ui.notify('Goal not set.', 'info');
        return;
      }
    }

    try {
      const goal = state.set(condition, 'derived', tokenBudgetOpts());
      persistGoalSnapshot(ctx);
      ctx.ui.setStatus(STATUS_KEY, formatStatus(goal));
      // Only inject the activation nudge when the agent is idle (interactive
      // /goal). When deriving at before_agent_start, the agent is already about
      // to run the user's prompt — injecting here throws "Agent is already
      // processing a prompt". That run naturally reaches agent_end, where the
      // engine evaluates the goal.
      if (activate) {
        pi.sendUserMessage(buildActivationMessage(goal.condition));
      }
    } catch (err) {
      ctx.ui.notify(err instanceof Error ? err.message : 'Failed to set goal.', 'error');
    }
  }

  function persistGoalSnapshot(ctx: ExtensionContext, goalOverride?: ActiveGoal): void {
    const sessionId = currentSessionId(ctx);
    if (!sessionId) return;
    const goal = goalOverride ?? state.get();
    if (!goal) return;
    try {
      if (typeof pi.appendEntry === 'function') {
        pi.appendEntry(GOAL_SNAPSHOT_ENTRY, createGoalSnapshot(goal, sessionId));
      }
    } catch {
      console.error('[pi-goal] failed to persist goal snapshot');
    }
  }

  function restoreSavedGoal(ctx: ExtensionContext, sessionId: string): ActiveGoal | undefined {
    const sm = ctx.sessionManager as
      | {
          getBranch?: () => unknown;
          getEntries?: () => unknown;
        }
      | undefined;
    const branch = readEntries(() => sm?.getBranch?.());
    const entries = readEntries(() => sm?.getEntries?.());
    let warnedMalformed = false;
    let warnedUnsupported = false;
    for (const data of collectSnapshotCandidates(branch, entries)) {
      const parsed = parseGoalSnapshot(data, sessionId);
      if (!parsed) continue;
      if (!parsed.ok) {
        if (parsed.reason === 'unsupported' && !warnedUnsupported) {
          warnedUnsupported = true;
          ctx.ui.notify(
            'Saved goal snapshot was ignored: unsupported snapshot version.',
            'warning',
          );
        } else if (parsed.reason === 'malformed' && !warnedMalformed) {
          warnedMalformed = true;
          ctx.ui.notify('Saved goal snapshot was ignored: malformed snapshot.', 'warning');
        }
        continue;
      }
      try {
        return state.restore(parsed.snapshot);
      } catch {
        if (!warnedMalformed) {
          warnedMalformed = true;
          ctx.ui.notify('Saved goal snapshot was ignored: malformed snapshot.', 'warning');
        }
      }
    }
    return undefined;
  }

  function tokenBudgetOpts(): { tokenBudget?: number } {
    return config.tokenBudget ? { tokenBudget: config.tokenBudget } : {};
  }
}

function readEntries(read: () => unknown): unknown[] {
  try {
    const value = read();
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function collectSnapshotCandidates(branch: unknown[], entries: unknown[]): unknown[] {
  const candidates: unknown[] = [];
  const seen = new Set<unknown>();
  const appendLatestFirst = (source: unknown[]): void => {
    for (let index = source.length - 1; index >= 0; index -= 1) {
      const entry = source[index] as
        | { type?: unknown; customType?: unknown; data?: unknown }
        | undefined;
      if (!entry || entry.type !== 'custom' || entry.customType !== GOAL_SNAPSHOT_ENTRY) continue;
      if (seen.has(entry.data)) continue;
      seen.add(entry.data);
      candidates.push(entry.data);
    }
  };
  appendLatestFirst(branch);
  appendLatestFirst(entries);
  return candidates;
}

function currentSessionId(ctx: ExtensionContext): string | undefined {
  const sm = ctx.sessionManager as { getSessionId?: () => unknown } | undefined;
  if (!sm || typeof sm.getSessionId !== 'function') return undefined;
  try {
    const sessionId = sm.getSessionId();
    return typeof sessionId === 'string' && sessionId ? sessionId : undefined;
  } catch {
    return undefined;
  }
}

function formatStatus(goal: ActiveGoal | undefined): string {
  if (!goal) return 'goal: none';
  if (goal.status === 'active') return `goal: active (${goal.iterations})`;
  return `goal: ${goal.status}`;
}

function formatDetail(goal: ActiveGoal, effectiveBudget = goal.tokenBudget): string {
  const lines = [
    `Goal (${goal.origin}): ${goal.condition}`,
    `Status: ${goal.status}`,
    `Rounds: ${goal.iterations}`,
  ];
  if (effectiveBudget !== undefined) {
    lines.push(`Tokens: ~${goal.tokensUsed} / ${effectiveBudget}`);
  }
  if (goal.lastReason) lines.push(`Last check: ${goal.lastReason}`);
  lines.push('/goal clear to stop early');
  return lines.join('\n');
}
