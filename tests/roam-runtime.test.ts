import type { FeatureContext, FeatureTool } from '../packages/shared/src/feature.ts';
import { createListeners } from '../packages/shared/roam/extension/listeners.ts';
import { createApprovals } from '../packages/shared/roam/extension/approval.ts';
import { idleKey } from '../packages/shared/roam/extension/capacity.ts';
import { describe, expect, it } from 'vitest';
import { historyWindow } from '../packages/shared/roam/extension/history.ts';
import { catalog } from '../packages/shared/roam/extension/catalog.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { sessionStore } from '../packages/shared/roam/extension/persistence.ts';
import { resolve } from 'node:path';
import { readProfile } from '../packages/shared/roam/extension/build.mjs';

describe('Roam Work runtime', () => {
  it('reads capabilities without evaluating the Roam entry or importing feature code', () => {
    expect(readProfile('roam.ts', `
      import { registerFeature } from './missing.js';
      throw new Error('must not run');
      export const profile = { models: true, external: ['mem0ai'] } satisfies RoamProfile;
    `)).toEqual({ models: true, external: ['mem0ai'] });
    expect(() => readProfile('roam.ts', 'export const profile = { approval: compute() };')).toThrow();
  });

  it('keeps a bounded tail of the latest relevant turn, including JSON escaping', () => {
    const content = '\n你好'.repeat(1100000) + 'NEWEST';
    const result = historyWindow(
      [
        { role: 'user', timestamp: 1, content },
        { role: 'toolResult', content: [] },
      ],
      'turns',
    );
    expect(result).toHaveLength(1);
    expect(result[0].content.endsWith('NEWEST')).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(6 * 1024 * 1024);
  });
  it('keeps assistant authorship and budgets every escaped byte plus formatting', () => {
    const result = historyWindow(
      [
        {
          role: 'assistant',
          timestamp: 1,
          content: [{ type: 'text', text: '\x01'.repeat(1100000) + 'TAIL' }],
        },
      ],
      'turns',
    );
    expect(result[0]?.role).toBe('assistant');
    expect(result[0].content[0].text.endsWith('TAIL')).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(6 * 1024 * 1024);
  });

  it('publishes both machine schemas without changing the originals', () => {
    const make = (key: string) => ({
      name: 'search',
      description: 'search',
      parameters: { type: 'object', required: [key], properties: { [key]: { type: 'string' } } },
    });
    const first = make('query'),
      second = make('text');
    const entries = catalog([{ tools: [first] }, { tools: [second] }, { tools: [first] }]);
    expect(entries.get('search')?.parameters.anyOf).toEqual([first.parameters, second.parameters]);
    expect(first.parameters.required).toEqual(['query']);
  });
  it('keeps a shared description independent of Work registration order', () => {
    const a = { name: 'web_fetch', description: 'Fetch a URL.\nPrompt ignored.', parameters: {} };
    const b = { ...a, description: 'Fetch a URL.\nPrompt applied.' };
    for (const tools of [
      [a, b],
      [b, a],
    ]) {
      const description = catalog([{ tools }]).get('web_fetch')?.description;
      expect(description).toContain('Fetch a URL.');
      expect(description).not.toContain('Prompt ');
    }
  });
});

describe('Work snapshots', () => {
  it('keeps legacy captures readable and prefers a newer partition even when it is empty', async () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'pi-mem0-snapshots-'));
    const open = () => sessionStore(dir, 'fixture', 'conversation', dir, true);
    let store = open();
    try {
      await store.restore();
      store.appendEntry('pending', { scopeKey: 'A', turns: ['legacy'] });
      store.close();
      store = open();
      await store.restore();
      store.selectSnapshot('pending', 'B');
      store.appendEntry('pending', { scopeKey: 'B', turns: ['new'] });
      store.selectSnapshot('pending', 'A');
      expect(store.entries.map((entry) => entry.data)).toEqual([{ scopeKey: 'A', turns: ['legacy'] }]);
      store.appendEntry('pending', { scopeKey: 'A', turns: [] });
      store.close();
      store = open();
      await store.restore();
      store.selectSnapshot('pending', 'A');
      expect(store.entries.map((entry) => entry.data)).toEqual([{ scopeKey: 'A', turns: [] }]);
      store.selectSnapshot('pending', 'B');
      expect(store.entries.map((entry) => entry.data)).toEqual([{ scopeKey: 'B', turns: ['new'] }]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('conversation capacity', () => {
  it('admits the next conversation by reclaiming the oldest unpinned owner', () => {
    const sessions = new Map(
      Array.from(
        { length: 16 },
        (_, i) =>
          [String(i), { running: i === 0, feature: { busy: i === 1, retained: i === 2 } }] as const,
      ),
    );
    expect(idleKey(sessions)).toBe('3');
    for (const session of sessions.values()) Object.assign(session, { running: true });
    expect(idleKey(sessions)).toBeUndefined();
  });
});

describe('Work lifecycle listeners', () => {
  const ctx = {} as FeatureContext;
  it('chains transformations in order and snapshots registrations for each dispatch', async () => {
    const events = createListeners();
    const order: string[] = [];
    events.listen('input', async ({ text }) => {
      events.listen('input', () => {
        order.push('late');
      });
      return { action: 'transform', text: text + ' first' };
    });
    events.listen('input', ({ text }) => {
      order.push(text);
      return { action: 'transform', text: text + ' second' };
    });
    expect(await events.emit('input', { text: 'one' }, ctx)).toMatchObject({
      text: 'one first second',
    });
    await events.emit('input', { text: 'two' }, ctx);
    expect(order).toEqual(['one first', 'two first', 'late']);
  });
  it('keeps both prompt additions and both discovered skill paths', async () => {
    const events = createListeners();
    for (const item of ['a', 'b']) {
      events.listen('before_agent_start', ({ systemPrompt }) => ({
        systemPrompt: systemPrompt + item,
        message: { content: item },
      }));
      events.listen('resources_discover', () => ({ skillPaths: [item] }));
    }
    expect(await events.emit('before_agent_start', { systemPrompt: 'base' }, ctx)).toEqual({
      systemPrompt: 'baseab',
      message: { content: 'a\n\nb' },
    });
    expect(await events.emit('resources_discover', {}, ctx)).toEqual({ skillPaths: ['a', 'b'] });
  });
  it('stops at the first policy denial', async () => {
    const events = createListeners();
    events.listen('tool_call', () => ({ block: true, reason: 'denied' }));
    events.listen('tool_call', () => {
      throw Error('must not run');
    });
    expect(await events.emit('tool_call', {}, ctx)).toEqual({ block: true, reason: 'denied' });
  });
});

describe('Work approvals', () => {
  it('rejects oversized batch checks before requesting approval', async () => {
    const approvals = createApprovals();
    const tool: FeatureTool = {
      name: 'batch', label: 'Batch', description: 'test', parameters: {},
      async execute(_call, _args, _signal, _update, ctx) {
        await ctx.ui.confirm?.('confirm', 'batch', { policyChecks: ['x'.repeat(1024 * 1024 + 1)] });
        return { content: [], details: undefined };
      },
    };
    await expect(
      approvals.execute(tool, 'batch', {}, new AbortController().signal, { ui: {} } as FeatureContext),
    ).rejects.toThrow('policy_check_limit');
  });

  it.each([
    'sequential',
    'parallel',
  ] as const)('runs %s policy checks before committing an approved batch', async (executionMode) => {
    const approvals = createApprovals();
    const order: string[] = [];
    const tool: FeatureTool = {
      name: 'batch',
      label: 'Batch',
      description: 'test',
      parameters: {},
      executionMode,
      async execute(call, _args, _signal, _update, ctx) {
        if (call !== 'batch') order.push(call);
        else if (await ctx.ui.confirm?.('confirm', call, { policyChecks: ['check a', 'check b'] }))
          order.push('write');
        return { content: [], details: undefined };
      },
    };
    const signal = new AbortController().signal;
    const writes: string[] = [];
    const issue = (call: string, args: string, extra = {}) =>
      approvals.execute(tool, call, { args, ...extra }, signal, { ui: {} } as FeatureContext, () => {
        writes.push(call);
      });
    const batch = await issue('batch', 'apply');
    if (!('token' in batch)) throw Error('Expected approval');
    const other =
      executionMode === 'sequential' ? issue('other', 'check a', { write: true }) : undefined;
    const checks = (async () => {
      for (const check of batch.policyChecks!) await issue(check, check);
    })();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toEqual(['check a', 'check b']);
    await checks;
    expect(writes).toEqual([]);
    await approvals.resume('batch', batch.token, true, signal);
    await other;
    expect(writes).toEqual(other ? ['batch', 'other'] : ['batch']);
    expect(order).toEqual(['check a', 'check b', 'write', ...(other ? ['other'] : [])]);
  });

  it('cancels queued desktop input before dispatch and keeps the next action behind approval', async () => {
    const approvals = createApprovals();
    const life = new AbortController();
    const cancel = new AbortController();
    const order: string[] = [];
    const tool: FeatureTool = {
      name: 'input', label: 'Input', description: 'test', parameters: {},
      executionMode: 'sequential',
      async execute(call, _args, _signal, _update, ctx) {
        order.push(call);
        if (call === 'first') await ctx.ui.confirm?.('confirm', call);
        return { content: [], details: undefined };
      },
    };
    const issue = (call: string, signal = life.signal) =>
      approvals.execute(tool, call, {}, signal, { ui: {} } as FeatureContext);
    const first = await issue('first');
    if (!('token' in first)) throw Error('Expected an approval');
    const skipped = issue('cancelled', cancel.signal);
    const last = issue('last');
    cancel.abort();
    await expect(skipped).rejects.toMatchObject({ name: 'AbortError' });
    expect(order).toEqual(['first']);
    await approvals.resume('first', first.token, true, life.signal);
    await last;
    expect(order).toEqual(['first', 'last']);
    expect(approvals.pending()).toBe(false);
  });

  it('isolates simultaneous prompts, cancels on shutdown and never replays a decision', async () => {
    const approvals = createApprovals();
    const lifetime = new AbortController();
    const writes: string[] = [];
    const tool: FeatureTool = {
      name: 'write',
      label: 'write',
      description: 'test',
      parameters: {},
      async execute(call, _args, _signal, _update, ctx) {
        if (await ctx.ui.confirm?.('write', call)) writes.push(call);
        return { content: [], details: undefined };
      },
    };
    const issue = (id: string) =>
      approvals.execute(tool, id, {}, lifetime.signal, { ui: {} } as FeatureContext);
    const [a, b] = await Promise.all([issue('a'), issue('b')]);
    if (!('token' in a && 'token' in b)) throw Error('Expected both prompts');
    await expect(approvals.resume('b', a.token, true, lifetime.signal)).rejects.toThrow(
      'approval_expired',
    );
    await approvals.resume('b', b.token, true, lifetime.signal);
    await expect(approvals.resume('b', b.token, true, lifetime.signal)).rejects.toThrow(
      'approval_expired',
    );
    expect(approvals.pending()).toBe(true);
    lifetime.abort();
    expect(approvals.pending()).toBe(false);
    await expect(approvals.resume('a', a.token, true, lifetime.signal)).rejects.toThrow(
      'approval_expired',
    );
    expect(writes).toEqual(['b']);
  });
});
