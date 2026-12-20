import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { events } = vi.hoisted(() => ({ events: [] as Array<Record<string, unknown>> }));
vi.mock('@earendil-works/pi-coding-agent', () => {
  throw new Error('Optional Pi runtime is unavailable');
});
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  loadConfigFromFile: () => ({}),
}));
vi.mock('../otel.js', () => ({
  createTelemetryExporter: () => ({
    publish: async (event: Record<string, unknown>) => {
      events.push(event);
    },
    flush: async () => {},
    close: async () => {},
  }),
}));

import telemetryExtension from '../extension.js';

const CORRELATION_KEYS = [
  'PI_TELEMETRY_TRACE_ID',
  'PI_TELEMETRY_SESSION_ID',
  'PI_TELEMETRY_OWNER_PID',
  'PI_TELEMETRY_PARENT_TOOL_CALL_ID',
  'PI_TELEMETRY_TASK_RUN_ID',
  'PI_TELEMETRY_SUBAGENT_NAME',
  'PI_TELEMETRY_SUBAGENT_AGENT',
  'PI_SUBAGENT_CHILD_AGENT',
] as const;

describe('legacy default path without the host runtime', () => {
  let inheritedCorrelation: Array<[string, string | undefined]>;

  beforeEach(() => {
    events.length = 0;
    // isSubagent is computed from correlation env at factory time; isolate it.
    inheritedCorrelation = CORRELATION_KEYS.map((key) => [key, process.env[key]]);
    for (const key of CORRELATION_KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const [key, value] of inheritedCorrelation) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('does not throw from session_start, warns once, and still numbers resumed prompts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const handlers = new Map<string, (...args: any[]) => unknown>();
      telemetryExtension({
        on: (name: string, handler: (...args: any[]) => unknown) => handlers.set(name, handler),
        registerCommand() {},
      } as any);
      const getEntries = vi.fn(() => [
        { type: 'message', message: { role: 'user' } },
        { type: 'message', message: { role: 'user' } },
      ]);
      await expect(
        handlers.get('session_start')!(
          {},
          { sessionManager: { getSessionId: () => 'resumed', getEntries } },
        ),
      ).resolves.toBeUndefined();
      expect(getEntries.mock.calls.length).toBeGreaterThan(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('[pi-telemetry]');

      // Without the runtime, settlement is unsupported: agent_end completes the trace.
      await handlers.get('input')!({ text: 'hello' }, {});
      await handlers.get('turn_start')!({ timestamp: Date.now() }, {});
      expect(events.find((event) => event.type === 'chat_turn_started')?.promptNumber).toBe(3);
      await handlers.get('agent_end')!({ messages: [] }, {});
      expect(events.filter((event) => event.type === 'chat_turn_completed')).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
