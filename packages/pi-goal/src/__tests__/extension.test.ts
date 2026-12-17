import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock derive so `/goal` (no-arg) derivation is deterministic.
const deriveCondition = vi.fn();
vi.mock('../derive.js', () => ({
  deriveCondition: (...args: unknown[]) => deriveCondition(...args),
}));
// Mock evaluate so agent_end doesn't hit a live model.
const evaluateCondition = vi.fn();
vi.mock('../evaluate.js', () => ({
  evaluateCondition: (...args: unknown[]) => evaluateCondition(...args),
}));
// Mock buildSessionContext so the interactive /goal path reads controllable
// conversation history from the (mocked) session manager.
const sessionMessages = vi.fn(() => [] as unknown[]);
vi.mock('@earendil-works/pi-coding-agent', () => ({
  buildSessionContext: () => ({ messages: sessionMessages() }),
}));

import goalExtension from '../extension.js';

type Handler = (event: unknown, ctx: unknown) => Promise<void>;
type CommandOpts = {
  description: string;
  getArgumentCompletions?: (prefix: string) => Array<{ label: string; value: string }>;
  handler: (args: string, ctx: unknown) => Promise<void>;
};

function createMockPi(flagValue?: string) {
  const commands = new Map<string, CommandOpts>();
  const eventHandlers: Record<string, Handler[]> = {};
  const sendUserMessage = vi.fn();
  const flags = new Map<string, boolean | string>();
  return {
    commands,
    eventHandlers,
    sendUserMessage,
    flags,
    registerTool: vi.fn(),
    registerCommand: vi.fn((name: string, opts: CommandOpts) => commands.set(name, opts)),
    registerFlag: vi.fn((name: string) => {
      if (flagValue !== undefined) flags.set(name, flagValue);
    }),
    getFlag: vi.fn((name: string) => flags.get(name)),
    on: vi.fn((event: string, handler: Handler) => {
      if (!eventHandlers[event]) eventHandlers[event] = [];
      eventHandlers[event].push(handler);
    }),
    appendEntry: vi.fn(),
  };
}

function createMockCtx(
  hasUI = true,
  session: { sessionId?: string; entries?: unknown[]; branch?: unknown[] } = {},
) {
  return {
    cwd: '/tmp/pi-goal-test',
    hasUI,
    signal: undefined,
    ui: {
      setStatus: vi.fn(),
      notify: vi.fn(),
      confirm: vi.fn(async () => true),
    },
    modelRegistry: {
      find: () => ({}),
      getApiKeyAndHeaders: async () => ({ ok: true }),
    },
    sessionManager: {
      getSessionId: () => session.sessionId ?? 'test-session',
      getEntries: () => session.entries ?? [],
      getBranch: () => session.branch ?? session.entries ?? [],
      getLeafId: () => null,
    },
  };
}

// Inject a model so the engine is enabled without depending on settings files.
const injected = { model: { provider: 'p', model: 'm' } };

describe('goalExtension wiring', () => {
  beforeEach(() => {
    deriveCondition.mockReset();
    evaluateCondition.mockReset();
    sessionMessages.mockReset();
    sessionMessages.mockReturnValue([]);
  });

  it('registers the /goal command and lifecycle handlers', () => {
    const pi = createMockPi();
    goalExtension(pi as never, injected);
    expect(pi.commands.has('goal')).toBe(true);
    expect(pi.registerFlag).toHaveBeenCalledWith(
      'goal',
      expect.objectContaining({ type: 'string' }),
    );
    expect(pi.eventHandlers.session_start).toBeDefined();
    expect(pi.eventHandlers.before_agent_start).toBeDefined();
    expect(pi.eventHandlers.agent_end).toBeDefined();
    expect(pi.eventHandlers.session_shutdown).toBeDefined();
  });

  it('sets and activates a goal from the --goal flag at session start', async () => {
    const pi = createMockPi('all tests pass');
    goalExtension(pi as never, injected);
    const ctx = createMockCtx();
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendUserMessage.mock.calls[0]?.[0]).toContain('all tests pass');
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('pi-goal', expect.stringContaining('active'));
  });

  it('does not set a goal when the --goal flag is absent', async () => {
    const pi = createMockPi(); // no flag value
    goalExtension(pi as never, injected);
    const ctx = createMockCtx();
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it('defers empty --goal derivation to before_agent_start, using the prompt', async () => {
    const pi = createMockPi(''); // bare --goal (empty value)
    goalExtension(pi as never, injected);
    const ctx = createMockCtx();

    // session_start must NOT derive yet — no transcript exists.
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
    expect(deriveCondition).not.toHaveBeenCalled();
    expect(pi.sendUserMessage).not.toHaveBeenCalled();

    await pi.eventHandlers.before_agent_start![0]!(
      { type: 'before_agent_start', messageType: 'custom', message: { content: 'wake up' } },
      ctx,
    );
    expect(deriveCondition).not.toHaveBeenCalled();

    // First before_agent_start carries the prompt → derive and set the goal.
    deriveCondition.mockResolvedValue('The login endpoint returns 200 for valid credentials');
    await pi.eventHandlers.before_agent_start![0]!(
      { type: 'before_agent_start', prompt: 'make the login endpoint work' },
      ctx,
    );
    expect(deriveCondition).toHaveBeenCalledTimes(1);
    // The current turn's prompt must be part of the derivation transcript.
    expect(deriveCondition.mock.calls[0]?.[0]?.transcript).toContain(
      'make the login endpoint work',
    );
    // Goal is active…
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('pi-goal', expect.stringContaining('active'));
    // …but no activation message is injected here — the agent is about to run
    // this prompt; injecting would throw "already processing".
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it('only derives once even across multiple before_agent_start events', async () => {
    const pi = createMockPi('');
    goalExtension(pi as never, injected);
    const ctx = createMockCtx();
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
    deriveCondition.mockResolvedValue('some derived condition');
    await pi.eventHandlers.before_agent_start![0]!(
      { type: 'before_agent_start', prompt: 'first' },
      ctx,
    );
    await pi.eventHandlers.before_agent_start![0]!(
      { type: 'before_agent_start', prompt: 'second' },
      ctx,
    );
    expect(deriveCondition).toHaveBeenCalledTimes(1);
  });

  it('sets an explicit goal and injects an activation message', async () => {
    const pi = createMockPi();
    goalExtension(pi as never, injected);
    const ctx = createMockCtx();
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);

    await pi.commands.get('goal')!.handler('all tests pass', ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendUserMessage.mock.calls[0]?.[0]).toContain('all tests pass');
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('pi-goal', expect.stringContaining('active'));
  });

  it('clears a goal via keyword', async () => {
    const pi = createMockPi();
    goalExtension(pi as never, injected);
    const ctx = createMockCtx();
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);

    await pi.commands.get('goal')!.handler('build succeeds', ctx);
    pi.sendUserMessage.mockClear();
    await pi.commands.get('goal')!.handler('clear', ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(/cleared/i), 'info');
  });

  it('derives a goal on no-arg /goal and confirms in TUI', async () => {
    const pi = createMockPi();
    goalExtension(pi as never, injected);
    const ctx = createMockCtx(true);
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);

    // Session history (read via the mocked buildSessionContext) gives derive
    // something to work with.
    sessionMessages.mockReturnValue([{ role: 'user', content: 'make login work' }]);
    deriveCondition.mockResolvedValue('The login flow authenticates valid users');

    await pi.commands.get('goal')!.handler('', ctx);
    expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
    expect(pi.sendUserMessage).toHaveBeenCalledWith(
      expect.stringContaining('The login flow authenticates valid users'),
    );
  });

  it('does not set a derived goal when the user declines confirmation', async () => {
    const pi = createMockPi();
    goalExtension(pi as never, injected);
    const ctx = createMockCtx(true);
    ctx.ui.confirm = vi.fn(async () => false);
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
    sessionMessages.mockReturnValue([{ role: 'user', content: 'x' }]);
    deriveCondition.mockResolvedValue('some condition');

    await pi.commands.get('goal')!.handler('', ctx);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it('agent_end evaluates and continues an active goal', async () => {
    const pi = createMockPi();
    goalExtension(pi as never, injected);
    const ctx = createMockCtx();
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
    await pi.commands.get('goal')!.handler('all tests pass', ctx);
    pi.sendUserMessage.mockClear();

    evaluateCondition.mockResolvedValue({ ok: false, impossible: false, reason: 'still failing' });
    await pi.eventHandlers.agent_end![0]!(
      { type: 'agent_end', messages: [{ role: 'assistant', content: 'ran tests' }] },
      ctx,
    );
    expect(pi.sendUserMessage).toHaveBeenCalledWith(expect.stringContaining('still failing'), {
      deliverAs: 'followUp',
    });
  });

  it('agent_end is a no-op after the goal is cleared', async () => {
    const pi = createMockPi();
    goalExtension(pi as never, injected);
    const ctx = createMockCtx();
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
    await pi.commands.get('goal')!.handler('all tests pass', ctx);
    await pi.commands.get('goal')!.handler('clear', ctx);
    pi.sendUserMessage.mockClear();
    evaluateCondition.mockResolvedValue({ ok: false, impossible: false, reason: 'x' });

    await pi.eventHandlers.agent_end![0]!(
      { type: 'agent_end', messages: [{ role: 'assistant', content: 'y' }] },
      ctx,
    );
    expect(evaluateCondition).not.toHaveBeenCalled();
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it('shows status on no-arg /goal when a goal is already active', async () => {
    const pi = createMockPi();
    goalExtension(pi as never, injected);
    const ctx = createMockCtx();
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
    await pi.commands.get('goal')!.handler('build succeeds', ctx);

    await pi.commands.get('goal')!.handler('', ctx);
    expect(deriveCondition).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('build succeeds'),
      'info',
    );
  });

  it('persists goal snapshots and does not write cleared on shutdown', async () => {
    const pi = createMockPi();
    goalExtension(pi as never, injected);
    const ctx = createMockCtx();
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
    await pi.commands.get('goal')!.handler('build succeeds', ctx);
    const snapshots = pi.appendEntry.mock.calls.filter(
      ([type]) => type === 'pi-goal:snapshot',
    );
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.[1]).toMatchObject({
      version: 1,
      sessionId: 'test-session',
      status: 'active',
      condition: 'build succeeds',
    });
    pi.appendEntry.mockClear();
    await pi.eventHandlers.session_shutdown![0]!({ type: 'session_shutdown' }, ctx);
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it('restores an active snapshot once and resumes with remaining limits', async () => {
    const pi = createMockPi();
    goalExtension(pi as never, injected);
    const ctx = createMockCtx(true, {
      sessionId: 'session-1',
      branch: [
        {
          type: 'custom',
          customType: 'pi-goal:snapshot',
          data: {
            version: 1,
            sessionId: 'session-1',
            condition: 'finish the task',
            origin: 'explicit',
            status: 'active',
            iterations: 2,
            tokensUsed: 30,
            tokenBudget: 100,
            setAt: 100,
            lastReason: 'still failing',
            updatedAt: 200,
          },
        },
      ],
    });
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendUserMessage.mock.calls[0]?.[0]).toContain('finish the task');
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('pi-goal', 'goal: active (2)');
  });

  it('does not auto-resume terminal or cleared snapshots and ignores other sessions', async () => {
    for (const status of ['achieved', 'impossible', 'budget_limited', 'iteration_limited', 'cleared']) {
      const pi = createMockPi();
      goalExtension(pi as never, injected);
      const ctx = createMockCtx(true, {
        sessionId: 'session-1',
        branch: [
          {
            type: 'custom',
            customType: 'pi-goal:snapshot',
            data: {
              version: 1,
              sessionId: 'session-1',
              condition: 'task',
              origin: 'explicit',
              status,
              iterations: 1,
              tokensUsed: 10,
              setAt: 100,
              updatedAt: 200,
            },
          },
        ],
      });
      await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
      expect(pi.sendUserMessage).not.toHaveBeenCalled();
    }

    const pi = createMockPi();
    goalExtension(pi as never, injected);
    const other = createMockCtx(true, {
      sessionId: 'session-2',
      branch: [
        {
          type: 'custom',
          customType: 'pi-goal:snapshot',
          data: { version: 1, sessionId: 'session-1', condition: 'old', origin: 'explicit', status: 'active', iterations: 1, tokensUsed: 1, setAt: 1, updatedAt: 2 },
        },
      ],
    });
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, other);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it('prefers an explicit --goal flag over a restored snapshot', async () => {
    const pi = createMockPi('new condition');
    goalExtension(pi as never, injected);
    const ctx = createMockCtx(true, {
      sessionId: 'session-1',
      branch: [
        {
          type: 'custom',
          customType: 'pi-goal:snapshot',
          data: { version: 1, sessionId: 'session-1', condition: 'old goal', origin: 'explicit', status: 'active', iterations: 3, tokensUsed: 5, setAt: 1, updatedAt: 2 },
        },
      ],
    });
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendUserMessage.mock.calls[0]?.[0]).toContain('new condition');
    expect(pi.appendEntry).toHaveBeenCalledWith(
      'pi-goal:snapshot',
      expect.objectContaining({ condition: 'new condition', iterations: 0 }),
    );
  });

  it('persists cleared snapshots so /goal clear stays cleared', async () => {
    const pi = createMockPi();
    goalExtension(pi as never, injected);
    const ctx = createMockCtx();
    await pi.eventHandlers.session_start![0]!({ type: 'session_start' }, ctx);
    await pi.commands.get('goal')!.handler('task', ctx);
    await pi.commands.get('goal')!.handler('clear', ctx);
    const cleared = pi.appendEntry.mock.calls
      .filter(([type]) => type === 'pi-goal:snapshot')
      .at(-1)?.[1];
    expect(cleared).toMatchObject({ status: 'cleared', condition: 'task' });

    const restoredPi = createMockPi();
    goalExtension(restoredPi as never, injected);
    const restoredCtx = createMockCtx(true, {
      sessionId: 'test-session',
      branch: [{ type: 'custom', customType: 'pi-goal:snapshot', data: cleared }],
    });
    await restoredPi.eventHandlers.session_start![0]!({ type: 'session_start' }, restoredCtx);
    expect(restoredPi.sendUserMessage).not.toHaveBeenCalled();
    expect(restoredCtx.ui.setStatus).toHaveBeenLastCalledWith('pi-goal', 'goal: cleared');
  });
});
