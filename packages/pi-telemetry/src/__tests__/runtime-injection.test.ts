import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runtimeLoads, events } = vi.hoisted(() => ({
  runtimeLoads: vi.fn(),
  events: [] as Array<Record<string, unknown>>,
}));
vi.mock('@earendil-works/pi-coding-agent', () => {
  runtimeLoads();
  return {
    VERSION: '9.9.9',
    convertToLlm: (messages: unknown[]) => messages,
  };
});
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  loadConfigFromFile: () => ({ includePayloads: true }),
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

describe('telemetryExtension with injected runtime', () => {
  let inheritedCorrelation: Array<[string, string | undefined]>;

  beforeEach(() => {
    events.length = 0;
    runtimeLoads.mockClear();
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

  it('uses the injected runtime without a dynamic host import and numbers resumed prompts', async () => {
    const convertToLlm = vi.fn((messages: any[]) => messages);
    const handlers = new Map<string, (...args: any[]) => unknown>();
    telemetryExtension(
      {
        on: (name: string, handler: (...args: any[]) => unknown) => handlers.set(name, handler),
        registerCommand() {},
      } as any,
      { version: '1.4.0', convertToLlm },
    );
    const getEntries = vi.fn(() => [
      { type: 'message', message: { role: 'user' } },
      { type: 'message', message: { role: 'assistant' } },
      { type: 'message', message: { role: 'user' } },
    ]);
    await handlers.get('session_start')!(
      {},
      { sessionManager: { getSessionId: () => 'resumed', getEntries } },
    );
    expect(runtimeLoads.mock.calls.length).toBe(0);
    expect(getEntries.mock.calls.length).toBeGreaterThan(0);

    await handlers.get('context')!({ messages: [{ role: 'user', content: 'hi' }] }, {});
    expect(convertToLlm).toHaveBeenCalledWith([{ role: 'user', content: 'hi' }]);

    await handlers.get('input')!({ text: 'next' }, {});
    await handlers.get('turn_start')!({ timestamp: Date.now() }, {});
    const started = events.find((event) => event.type === 'chat_turn_started');
    expect(started?.promptNumber).toBe(3);

    await handlers.get('agent_end')!({ messages: [] }, {});
    expect(events.filter((event) => event.type === 'chat_turn_completed')).toHaveLength(0);
    await handlers.get('agent_settled')!({}, {});
    expect(events.filter((event) => event.type === 'chat_turn_completed')).toHaveLength(1);
  });
});
