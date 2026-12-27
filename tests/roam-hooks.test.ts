import { describe, expect, it, vi } from 'vitest';
import { createHooks } from '../packages/shared/roam/extension/hooks.ts';

vi.mock('@earendil-works/pi-roam/v1/harness', () => ({ inputAuthor: vi.fn() }));
vi.mock('@earendil-works/pi-roam/v1/worker', () => ({
  hook: (type: string, hooks: object) => ({ type, ...hooks }),
  GenerationTask: 'generate',
  ToolTask: 'tool',
  CompactionTask: 'compact',
  CompactionEntry: { kind: 'compact' },
  ResetEntry: { kind: 'reset' },
}));
const profile = vi.hoisted(() => ({ compaction: true, observe: 'telemetry', continuation: false }));
// Generated modules have no source path. Vitest matches their literal import IDs.
vi.mock('./identity.ts', () => ({
  id: 'test',
  profile,
}));
vi.mock('./policies.ts', () => ({ commandOperation: vi.fn() }));
vi.mock('../packages/shared/roam/extension/plugin.ts', () => ({}));

describe('Roam generation hooks', () => {
  function fixture(capturePayloads = false) {
    const emit = vi.fn();
    const session = { feature: { emit, has: () => false, useModels() {}, capturePayloads } };
    const latestHeadMarker = vi.fn(async () => ({ kind: 'compact', id: 1 }));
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
    expect(emit.mock.calls.at(-1)?.[1]).toEqual({ toolCallId: '1', toolName: 'read', isError: true });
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
