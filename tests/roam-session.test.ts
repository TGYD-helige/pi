import { describe, it, expect, vi } from 'vitest';
import { createSession } from '../packages/shared/roam/extension/session.ts';
import { failureResult } from '../packages/shared/roam/extension/failure.ts';

vi.mock('./identity.ts', () => ({
  id: 'fixture',
  profile: { approval: true, trackWrites: ['write'] },
}));
vi.mock('./agent-error.ts', () => import('../packages/shared/src/agent-error.ts'));
vi.mock('./policies.ts', () => ({ commandOperation: () => undefined }));

describe('Work tool results', () => {
  it('delivers later histories to the same listener when a conversation starts empty', async () => {
    const listener = vi.fn();
    const session = createSession(
      '.',
      'key',
      async () => {},
      '.',
      (host) => host.onHistory(listener),
      (execute) => execute,
      () => {},
    );
    const ctx = {} as never;
    const model = { provider: 'fixture', id: 'local' };
    const history = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: [] },
    ];
    try {
      await session.selectModel(model as never, ctx);
      await session.input('first', undefined, [], ctx);
      const sources = {plugins:['fixture'], history:[]};
      await session.input('second', undefined, history as never, ctx,sources);
      expect(listener.mock.calls).toEqual([
        [[], model, undefined],
        [history, model,sources],
      ]);
    } finally {
      await session.close();
    }
  });

  it('preserves bounded causes for plain failures', () => {
    const result = failureResult('database is locked\n' + 'x'.repeat(6000)).structuredContent.error;
    expect(result.cause?.message).toMatch(/^database is locked /);
    expect(result.cause?.message.length).toBeLessThanOrEqual(4096);
  });
  it('reports immediate and confirmed writes once, excluding errors and declines', async () => {
    const turns: unknown[] = [];
    const session = createSession(
      '.',
      'key',
      async () => {},
      '.',
      (host) => {
        host.listen('turn_end', (event) => {
          turns.push(event.toolResults);
        });
      },
      (execute) => execute,
      () => {},
    );
    const ctx = {} as never;
    for (const call of ['direct', 'yes', 'no', 'failed']) {
      const result = await session.execute(
        {
          name: 'write',
          label: 'write',
          parameters: {},
          description: 'fixture',
          async execute(_, args, signal, update, context) {
            if (call === 'yes' || call === 'no') await context.ui.confirm?.('write', 'test');
            return { content: [], details: undefined, isError: call === 'failed' };
          },
        },
        call,
        {},
        ctx,
      );
      if ('token' in result) await session.resume(call, result.token, call === 'yes', ctx);
    }
    await session.response({ role: 'assistant' } as never, ctx);
    await session.response({ role: 'assistant' } as never, ctx);
    expect(turns).toEqual([
      [
        { toolName: 'write', isError: false },
        { toolName: 'write', isError: false },
      ],
      [],
    ]);
    await session.close();
  });
});
