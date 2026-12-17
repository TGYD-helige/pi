/**
 * Session-scoped goal state. A single active goal per session, persisted as a
 * versioned custom session entry so the same session can resume after restart.
 */

export type GoalStatus =
  | 'active'
  | 'achieved'
  | 'impossible'
  | 'budget_limited'
  | 'iteration_limited'
  | 'cleared';

export type GoalOrigin = 'derived' | 'explicit';

export interface ActiveGoal {
  condition: string;
  origin: GoalOrigin;
  status: GoalStatus;
  iterations: number;
  setAt: number;
  lastReason?: string;
  tokenBudget?: number;
  tokensUsed: number;
}

/** Max length of a goal condition, matching Claude Code's 4000-char cap. */
export const MAX_CONDITION_LENGTH = 4000;

/** Custom session entry key used to persist goal snapshots. */
export const GOAL_SNAPSHOT_ENTRY = 'pi-goal:snapshot';
export const GOAL_SNAPSHOT_VERSION = 1;

export type GoalSnapshot = {
  version: number;
  sessionId: string;
  condition: string;
  origin: GoalOrigin;
  status: GoalStatus;
  iterations: number;
  tokensUsed: number;
  setAt: number;
  updatedAt: number;
  tokenBudget?: number;
  lastReason?: string;
};

export type GoalSnapshotParseResult =
  | { ok: true; snapshot: GoalSnapshot }
  | { ok: false; reason: 'malformed' | 'unsupported' };

export function createGoalSnapshot(
  goal: ActiveGoal,
  sessionId: string,
  updatedAt: number = Date.now(),
): GoalSnapshot {
  return {
    version: GOAL_SNAPSHOT_VERSION,
    sessionId,
    condition: goal.condition,
    origin: goal.origin,
    status: goal.status,
    iterations: goal.iterations,
    tokensUsed: goal.tokensUsed,
    setAt: goal.setAt,
    updatedAt,
    ...(goal.tokenBudget !== undefined ? { tokenBudget: goal.tokenBudget } : {}),
    ...(goal.lastReason !== undefined ? { lastReason: goal.lastReason } : {}),
  };
}

/**
 * Parse and validate a persisted goal snapshot. Snapshots belonging to another
 * session return undefined so new sessions and forks never inherit a goal.
 */
export function parseGoalSnapshot(
  data: unknown,
  sessionId: string,
): GoalSnapshotParseResult | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, reason: 'malformed' };
  }
  const record = data as Record<string, unknown>;
  if (typeof record.sessionId === 'string' && record.sessionId !== sessionId) {
    return undefined;
  }
  if (typeof record.version !== 'number' || !Number.isInteger(record.version)) {
    return { ok: false, reason: 'malformed' };
  }
  if (record.version !== GOAL_SNAPSHOT_VERSION) {
    return { ok: false, reason: 'unsupported' };
  }
  if (record.sessionId !== sessionId) {
    return { ok: false, reason: 'malformed' };
  }
  if (
    typeof record.condition !== 'string' ||
    !record.condition.trim() ||
    record.condition.length > MAX_CONDITION_LENGTH
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (record.origin !== 'derived' && record.origin !== 'explicit') {
    return { ok: false, reason: 'malformed' };
  }
  if (
    record.status !== 'active' &&
    record.status !== 'achieved' &&
    record.status !== 'impossible' &&
    record.status !== 'budget_limited' &&
    record.status !== 'iteration_limited' &&
    record.status !== 'cleared'
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (
    !isFiniteNonNegative(record.iterations) ||
    !Number.isInteger(record.iterations) ||
    !isFiniteNonNegative(record.tokensUsed) ||
    !isFiniteNumber(record.setAt) ||
    !isFiniteNumber(record.updatedAt)
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (
    record.tokenBudget !== undefined &&
    (!isFiniteNumber(record.tokenBudget) || record.tokenBudget <= 0)
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (record.lastReason !== undefined && typeof record.lastReason !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  const snapshot: GoalSnapshot = {
    version: GOAL_SNAPSHOT_VERSION,
    sessionId,
    condition: record.condition as string,
    origin: record.origin as GoalOrigin,
    status: record.status as GoalStatus,
    iterations: record.iterations as number,
    tokensUsed: record.tokensUsed as number,
    setAt: record.setAt as number,
    updatedAt: record.updatedAt as number,
  };
  if (record.tokenBudget !== undefined) snapshot.tokenBudget = record.tokenBudget as number;
  if (record.lastReason !== undefined) snapshot.lastReason = record.lastReason as string;
  return { ok: true, snapshot };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

/** Keywords that clear an active goal (matches Claude Code's clear-keyword set). */
export const CLEAR_KEYWORDS = new Set(['clear', 'stop', 'off', 'reset', 'none', 'cancel']);

export function isClearKeyword(arg: string): boolean {
  return CLEAR_KEYWORDS.has(arg.trim().toLowerCase());
}

/**
 * Holds the single active goal for a session. Instantiated per-session in the
 * extension; not shared across sessions.
 */
export class GoalState {
  private goal: ActiveGoal | undefined;

  get(): ActiveGoal | undefined {
    return this.goal;
  }

  isActive(): boolean {
    return this.goal?.status === 'active';
  }

  /**
   * Set (or replace) the active goal. Throws on an empty or over-long condition
   * so callers can surface a sanitized error to the user.
   */
  set(condition: string, origin: GoalOrigin, options: { tokenBudget?: number } = {}): ActiveGoal {
    const trimmed = condition.trim();
    if (!trimmed) {
      throw new Error('Goal condition cannot be empty');
    }
    if (trimmed.length > MAX_CONDITION_LENGTH) {
      throw new Error(`Goal condition is limited to ${MAX_CONDITION_LENGTH} characters`);
    }
    const goal: ActiveGoal = {
      condition: trimmed,
      origin,
      status: 'active',
      iterations: 0,
      setAt: Date.now(),
      tokensUsed: 0,
    };
    if (typeof options.tokenBudget === 'number' && options.tokenBudget > 0) {
      goal.tokenBudget = options.tokenBudget;
    }
    this.goal = goal;
    return goal;
  }

  /** Restore a validated snapshot into memory, including terminal states. */
  restore(snapshot: GoalSnapshot): ActiveGoal {
    const trimmed = snapshot.condition.trim();
    if (!trimmed) {
      throw new Error('Goal condition cannot be empty');
    }
    if (trimmed.length > MAX_CONDITION_LENGTH) {
      throw new Error(`Goal condition is limited to ${MAX_CONDITION_LENGTH} characters`);
    }
    const goal: ActiveGoal = {
      condition: snapshot.condition,
      origin: snapshot.origin,
      status: snapshot.status,
      iterations: snapshot.iterations,
      setAt: snapshot.setAt,
      tokensUsed: snapshot.tokensUsed,
    };
    if (snapshot.tokenBudget !== undefined) goal.tokenBudget = snapshot.tokenBudget;
    if (snapshot.lastReason !== undefined) goal.lastReason = snapshot.lastReason;
    this.goal = goal;
    return goal;
  }

  /** Release the in-memory reference without marking the goal cleared. */
  release(): void {
    this.goal = undefined;
  }

  clear(): ActiveGoal | undefined {
    const previous = this.goal;
    if (previous) {
      previous.status = 'cleared';
    }
    this.goal = undefined;
    return previous;
  }

  /** Record a not-yet-met round: bump iterations, store the evaluator's reason. */
  recordIteration(reason: string, tokensUsed: number): ActiveGoal | undefined {
    if (!this.goal) return undefined;
    this.goal.iterations += 1;
    this.goal.lastReason = reason;
    this.goal.tokensUsed = tokensUsed;
    return this.goal;
  }

  markAchieved(reason: string): ActiveGoal | undefined {
    return this.transition('achieved', reason);
  }

  markImpossible(reason: string): ActiveGoal | undefined {
    return this.transition('impossible', reason);
  }

  markBudgetLimited(reason?: string): ActiveGoal | undefined {
    return this.transition('budget_limited', reason);
  }

  markIterationLimited(reason?: string): ActiveGoal | undefined {
    return this.transition('iteration_limited', reason);
  }

  private transition(status: GoalStatus, reason?: string): ActiveGoal | undefined {
    if (!this.goal) return undefined;
    this.goal.status = status;
    if (reason !== undefined) {
      this.goal.lastReason = reason;
    }
    return this.goal;
  }
}
