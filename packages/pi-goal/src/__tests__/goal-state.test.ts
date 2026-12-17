import { describe, expect, it } from 'vitest';
import {
  createGoalSnapshot,
  GOAL_SNAPSHOT_VERSION,
  GoalState,
  isClearKeyword,
  MAX_CONDITION_LENGTH,
  parseGoalSnapshot,
} from '../goal-state.js';

describe('GoalState', () => {
  it('sets an active goal and reports it', () => {
    const state = new GoalState();
    const goal = state.set('all tests pass', 'explicit');
    expect(goal.condition).toBe('all tests pass');
    expect(goal.origin).toBe('explicit');
    expect(goal.status).toBe('active');
    expect(goal.iterations).toBe(0);
    expect(state.isActive()).toBe(true);
    expect(state.get()).toBe(goal);
  });

  it('trims the condition and rejects empty', () => {
    const state = new GoalState();
    expect(state.set('  spaced  ', 'derived').condition).toBe('spaced');
    expect(() => state.set('   ', 'derived')).toThrow(/empty/i);
  });

  it('rejects conditions over the length cap', () => {
    const state = new GoalState();
    const tooLong = 'x'.repeat(MAX_CONDITION_LENGTH + 1);
    expect(() => state.set(tooLong, 'explicit')).toThrow(/4000 characters/);
  });

  it('carries a token budget when provided', () => {
    const state = new GoalState();
    expect(state.set('c', 'explicit', { tokenBudget: 1000 }).tokenBudget).toBe(1000);
    expect(state.set('c', 'explicit', { tokenBudget: 0 }).tokenBudget).toBeUndefined();
  });

  it('records iterations and last reason', () => {
    const state = new GoalState();
    state.set('c', 'derived');
    state.recordIteration('still failing', 42);
    const goal = state.get();
    expect(goal?.iterations).toBe(1);
    expect(goal?.lastReason).toBe('still failing');
    expect(goal?.tokensUsed).toBe(42);
  });

  it('transitions through terminal states', () => {
    const state = new GoalState();
    state.set('c', 'derived');
    state.markAchieved('done');
    expect(state.get()?.status).toBe('achieved');
    expect(state.get()?.lastReason).toBe('done');
    expect(state.isActive()).toBe(false);

    state.set('c2', 'derived');
    state.markImpossible('cannot');
    expect(state.get()?.status).toBe('impossible');

    state.set('c3', 'derived');
    state.markBudgetLimited();
    expect(state.get()?.status).toBe('budget_limited');

    state.set('c4', 'derived');
    state.markIterationLimited();
    expect(state.get()?.status).toBe('iteration_limited');
  });

  it('clears the goal', () => {
    const state = new GoalState();
    state.set('c', 'explicit');
    const cleared = state.clear();
    expect(cleared?.status).toBe('cleared');
    expect(state.get()).toBeUndefined();
    expect(state.isActive()).toBe(false);
  });

  it('mutation methods are no-ops without an active goal', () => {
    const state = new GoalState();
    expect(state.recordIteration('x', 1)).toBeUndefined();
    expect(state.markAchieved('x')).toBeUndefined();
    expect(state.clear()).toBeUndefined();
  });

  it('restores a snapshot and releases without marking cleared', () => {
    const source = new GoalState();
    source.set('finish the task', 'explicit', { tokenBudget: 500 });
    source.recordIteration('still open', 42);
    const snapshot = createGoalSnapshot(source.get()!, 'session-1', 1234);
    const restored = new GoalState();
    const goal = restored.restore(snapshot);
    expect(goal).toMatchObject({
      condition: 'finish the task',
      origin: 'explicit',
      status: 'active',
      iterations: 1,
      tokensUsed: 42,
      tokenBudget: 500,
      lastReason: 'still open',
    });
    restored.release();
    expect(restored.get()).toBeUndefined();
    expect(goal.status).toBe('active');
  });
});

describe('goal snapshots', () => {
  it('round-trips validated snapshots and ignores other sessions', () => {
    const goal = {
      condition: 'all tests pass',
      origin: 'derived' as const,
      status: 'active' as const,
      iterations: 2,
      tokensUsed: 20,
      setAt: 100,
      tokenBudget: 1000,
      lastReason: 'one failure',
    };
    const snapshot = createGoalSnapshot(goal, 'session-1', 200);
    expect(snapshot.version).toBe(GOAL_SNAPSHOT_VERSION);
    expect(parseGoalSnapshot(snapshot, 'session-1')).toEqual({ ok: true, snapshot });
    expect(parseGoalSnapshot(snapshot, 'session-2')).toBeUndefined();
  });

  it('rejects malformed and unsupported-version snapshots', () => {
    expect(parseGoalSnapshot({ version: 99, sessionId: 's1' }, 's1')).toEqual({
      ok: false,
      reason: 'unsupported',
    });
    expect(parseGoalSnapshot({ version: 1, sessionId: 's1', condition: '' }, 's1')).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(parseGoalSnapshot(null, 's1')).toEqual({ ok: false, reason: 'malformed' });
  });
});

describe('isClearKeyword', () => {
  it('matches the clear keyword set case-insensitively', () => {
    for (const kw of ['clear', 'STOP', 'Off', 'reset', 'none', 'cancel']) {
      expect(isClearKeyword(kw)).toBe(true);
    }
    expect(isClearKeyword('  clear  ')).toBe(true);
  });

  it('does not match a real condition', () => {
    expect(isClearKeyword('stop the server from crashing')).toBe(false);
    expect(isClearKeyword('all tests pass')).toBe(false);
  });
});
