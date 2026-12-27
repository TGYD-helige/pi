import { describe, expect, it, vi } from 'vitest';
import { createHooks } from '../packages/shared/roam/extension/hooks.ts';

vi.mock('@earendil-works/pi-roam/v1/worker', () => ({
  hook: (type: string, hooks: object) => ({ type, ...hooks }),
  GenerationTask: 'generate',
  ToolTask: 'tool',
  CompactionTask: 'compact',
  CompactionEntry: { kind: 'compact' },
  ResetEntry: { kind: 'reset' },
}));
vi.mock('./identity.ts', () => ({
  id: 'test',
  profile: { compaction: true, observe: 'telemetry' },
}));
vi.mock('./policies.ts', () => ({}));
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
  it('delivers the latest head once even after more than 16 newer entries', async () => {
    const { emit, generation, api, latestHeadMarker } = fixture();
    for (let i = 0; i < 2; i++) await generation.beforeRequest({ messages: [] }, api, {});
    latestHeadMarker.mockResolvedValue({ kind: 'reset', id: 21 });
    await generation.beforeRequest({ messages: [] }, api, {});
    expect(emit.mock.calls.map((c) => c[0])).toEqual(['session_compact', 'session_tree']);
  });
  it('omits successful payloads before transport when capture is off', async () => {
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
    expect(emit.mock.calls.at(-1)?.[1].result.content[0].text).toBe('failed');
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
