import { describe, expect, it, vi } from 'vitest';
import { createHooks } from '../packages/shared/roam/extension/hooks.ts';
import { createSession } from '../packages/shared/roam/extension/machine.ts';

vi.mock('@earendil-works/pi-roam/v1', () => ({
  awaitWithContext: (value: unknown) => value,
  withAbortSignal: (abortSignal: AbortSignal) => ({ abortSignal }),
}));
vi.mock('./program.ts', () => ({ bootstrap: '', source: '' }));
vi.mock('./model-parameters.ts', () => import('../packages/shared/src/model-parameters.ts'));
vi.mock('@earendil-works/pi-roam/v1/harness', () => ({ inputAuthor: (entry: { author: unknown }) => entry.author }));
vi.mock('@earendil-works/pi-roam/v1/worker', () => ({
  hook: (type: string, hooks: object) => ({ type, ...hooks }),
  GenerationTask: 'generate',
  LiveDoc: { definition: { kind: 'live' } },
  ToolTask: 'tool',
  CompactionTask: 'compact',
  CompactionEntry: { kind: 'compact' },
  ResetEntry: { kind: 'reset' },
}));
const profile = vi.hoisted(() => ({ history: 'turns', compaction: true, observe: 'telemetry', continuation: false }));
// Generated modules have no source path. Vitest matches their literal import IDs.
vi.mock('./identity.ts', () => ({
  id: 'test',
  frameLimit: 12000000,
  profile,
}));
vi.mock('./policies.ts', () => ({ commandOperation: vi.fn() }));
vi.mock('../packages/shared/roam/extension/plugin.ts', () => ({}));

describe('Roam generation hooks', () => {
  function fixture(capturePayloads = false, summary = '') {
    const emit = vi.fn();
    const session = { feature: { emit, has: () => false, useModels() {}, capturePayloads } };
    const latestHeadMarker = vi.fn(async () => ({
      kind: 'compact',
      id: 1,
      ...(summary && { model: [{ content: summary }] }),
    }));
    const pool = {
      current: async () => session,
      open: { durable: { commit: (read: Function) => read({ latestHeadMarker }) } },
    };
    const hooks = createHooks(pool as never) as unknown as Array<Record<string, Function>>;
    const api = {
      conversationId: 1,
      entries: async () => ({
        items: Array.from({ length: 16 }, (_, i) => ({ id: 20 - i, kind: 'message' })),
      }),
    };
    return {
      emit,
      api,
      latestHeadMarker,
      generation: hooks.find((h) => h.beforeRequest)!,
      tool: hooks.find((h) => h.beforeTool)!,
    };
  }
  it.each(['history', 'input_plugins'])('delivers authors when only %s is registered', async (listener) => {
    const input = vi.fn(async () => ({}));
    const feature = { input, useModels() {}, has: (name: string) => name === listener };
    const user = (timestamp: number) => ({ role: 'user', timestamp, content: 'hello' });
    const view = {
      entries: ['old', 'current'].map(plugin => ({ author: { kind: 'plugin', plugin } })),
      contributions: [[user(1)], [user(2)]],
    };
    const durable = {
      commit: (read: Function) => read({
        latestHeadMarker: () => undefined,
        doc: () => ({ run: { inputs: [], first: 2 } }),
        entry: () => view.entries[1],
      }),
      conversation: vi.fn(() => ({ context: () => view })),
    };
    const hooks = createHooks({ current: () => ({ feature }), open: { durable } } as never) as unknown as Array<Record<string, Function>>;
    await hooks.find(h => h.beforeRequest)!.beforeRequest({ messages: [user(2)] }, { conversationId: 1 }, {});
    expect(input).toHaveBeenCalledWith('hello', undefined, [user(2)], {}, {
      plugins: ['current'], history: listener === 'history' ? [[2, 'current']] : [],
    });
    expect(durable.conversation).toHaveBeenCalledTimes(listener === 'history' ? 1 : 0);
  });

  it('finishes ordinary listeners without observation or continuation', async () => {
    const end = vi.fn();
    const session = {
      running: true,
      feature: { has: (name: string) => name === 'agent_settled', end },
    };
    profile.observe = '';
    try {
      const hooks = createHooks({ lookup: () => session } as never) as unknown as Array<
        Record<string, Function>
      >;
      await hooks
        .find((h) => h.onRunEnd)!
        .onRunEnd({ kind: 'answered' }, { conversationId: 1 }, {});
      expect(end).toHaveBeenCalledWith({}, 'completed');
    } finally {
      profile.observe = 'telemetry';
    }
  });
  it('does not deliver a lost generation to its replacement session', async () => {
    const end = vi.fn();
    const replacement = { running: false, feature: { has: () => true, end } };
    const hooks = createHooks({ lookup: () => replacement } as never) as unknown as Array<
      Record<string, Function>
    >;
    await hooks.find((h) => h.onRunEnd)!.onRunEnd({ kind: 'answered' }, { conversationId: 1 }, {});
    expect(end).not.toHaveBeenCalled();
  });
  it('does not repeat completion on run end after a yield', async () => {
    const end = vi.fn();
    const session = { running: true, feature: { has: () => true, end } };
    profile.continuation = true;
    try {
      const hooks = createHooks({
        lookup: () => session,
        current: async () => session,
      } as never) as unknown as Array<Record<string, Function>>;
      const generation = hooks.find((h) => h.onYield)!;
      const api = { conversationId: 1 };
      await generation.onYield({ role: 'assistant', content: [] }, api, {});
      await generation.onRunEnd({ kind: 'answered' }, api, {});
      expect(end).toHaveBeenCalledTimes(1);
    } finally {
      profile.continuation = false;
    }
  });
  it('delivers the latest head once even after more than 16 newer entries', async () => {
    const { emit, generation, api, latestHeadMarker } = fixture();
    for (let i = 0; i < 2; i++) await generation.beforeRequest({ messages: [] }, api, {});
    latestHeadMarker.mockResolvedValue({ kind: 'reset', id: 21 });
    await generation.beforeRequest({ messages: [] }, api, {});
    expect(emit.mock.calls.map((c) => c[0])).toEqual(['session_compact', 'session_tree']);
  });
  it.each([false, true])('preserves compaction accounting with capture=%s', async (capture) => {
    const { emit, generation, api } = fixture(capture, 'private summary');
    await generation.beforeRequest({ messages: [] }, api, {});
    expect(emit).toHaveBeenCalledWith(
      'session_compact',
      { headMarker: 1, compactionEntry: { summary: capture ? 'private summary' : '' } },
      {},
    );
  });
  it.each([
    false,
    true,
  ])('sends terminal response diagnostics to Work only with capture enabled (%s)', async (capturePayloads) => {
    const frames: string[] = [];
    const exited = Promise.withResolvers<number>();
    const starter = {
      async start(_: unknown, { onStdout }: { onStdout: (bytes: Buffer) => void }) {
        onStdout(Buffer.from('{"ready":true}\n'));
        return {
          write(line: Buffer) {
            frames.push(line.toString());
            onStdout(
              Buffer.from(
                JSON.stringify({ id: JSON.parse(line.toString()).id, capturePayloads }) + '\n',
              ),
            );
          },
          closeStdin: () => exited.resolve(0),
          close() {},
          exited: exited.promise,
        };
      },
    };
    const session = createSession(
      starter as never,
      {} as never,
      'test',
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
    );
    const ctx = {} as never;
    try {
      await session.start(ctx);
      await session.response(
        {
          role: 'assistant',
          stopReason: 'error',
          responseId: 'abc',
          usage: { output: 2 },
          content: [{ type: 'text', text: 'private response' }],
          errorMessage: 'private failure',
          diagnostics: [{ message: 'private diagnostic' }],
          rawStopReason: 'private reason',
        } as never,
        ctx,
      );
      const response = frames.at(-1)!;
      expect(JSON.parse(response)).toMatchObject({
        action: 'response',
        args: [{ stopReason: 'error', responseId: 'abc', usage: { output: 2 } }],
      });
      if (capturePayloads) expect(response).toContain('private failure');
      else expect(response).not.toContain('private');
    } finally {
      await session.close();
    }
  });
  it('reports first-token timing without forwarding a text or thinking sample', async () => {
    const emit = vi.fn(async () => {});
    const feature = { emit, provider: vi.fn(), has: () => true, capturePayloads: false };
    const durable = {
      observeConversation(_: unknown, { advance }: { advance: Function }) {
        const message = { content: [{ type: 'thinking', thinking: '秘密' }] };
        advance({
          kind: 'value',
          value: { docs: { live: { generation: { attempt: 1, message } } } },
        });
        return { detach() {} };
      },
    };
    const hooks = createHooks({
      current: async () => ({ feature }),
      open: { durable },
      lifetime: {},
    } as never) as unknown as Array<Record<string, Function>>;
    await hooks
      .find((h) => h.beforeProviderRequest)!
      .beforeProviderRequest({}, { conversationId: 1 }, {});
    expect(emit).toHaveBeenCalledWith(
      'message_update',
      { assistantMessageEvent: { type: 'roam_partial', attempt: 1 } },
      {},
    );
  });
  it('omits tool inputs and both successful and failed outputs before transport when capture is off', async () => {
    const { emit, tool, api } = fixture();
    const call = { id: '1', name: 'read', arguments: { path: 'private.txt' } };
    await tool.beforeTool(call, api, {});
    await tool.afterTool(call, { output: [{ type: 'text', text: 'private result' }] }, api, {});
    expect(emit).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(emit.mock.calls)).not.toContain('private');
    await tool.afterTool(
      call,
      { isError: true, output: [{ type: 'text', text: 'failed' }] },
      api,
      {},
    );
    expect(emit.mock.calls.at(-1)?.[1]).toEqual({
      toolCallId: '1',
      toolName: 'read',
      isError: true,
    });
  });
  it('bounds large payloads and preserves ordinary inputs and error diagnostics', async () => {
    const { emit, tool, api } = fixture(true);
    const call = { id: '1', name: 'read', arguments: { path: 'file.txt' } };
    await tool.beforeTool(call, api, {});
    await tool.afterTool(
      call,
      { output: [{ type: 'image', data: 'a'.repeat(13000000) }] },
      api,
      {},
    );
    await tool.afterTool(
      call,
      { isError: true, output: [{ type: 'text', text: 'failed' }] },
      api,
      {},
    );
    const body = JSON.stringify(emit.mock.calls);
    expect(body).toContain('file.txt');
    expect(body).toContain('failed');
    expect(body.length).toBeLessThan(100000);
  });
});
