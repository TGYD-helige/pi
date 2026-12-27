import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { registerFeature as teamwork } from '../packages/pi-teamwork/src/roam.ts';
import { createSession } from '../packages/shared/roam/extension/session.ts';
import { failureResult } from '../packages/shared/roam/extension/failure.ts';

vi.mock('./identity.ts', () => ({
  id: 'fixture',
  profile: { approval: true, trackWrites: ['write'] },
}));
vi.mock('./agent-error.ts', () => import('../packages/shared/src/agent-error.ts'));
vi.mock('./policies.ts', () => ({ commandOperation: () => undefined }));

describe('Work tool results', () => {
  it.skipIf(process.platform === 'win32')('compacts large Multica issues before returning them', async () => {
    const home = await mkdtemp(join(tmpdir(), 'pi-teamwork-roam-'));
    const binary = join(home, 'multica');
    vi.stubEnv('HOME', home);
    vi.stubEnv('PI_CODING_AGENT_DIR', home);
    const session = createSession(home, 'key', async () => {}, home, teamwork, (run) => run, () => {});
    const ctx = {} as never;
    try {
      await writeFile(
        join(home, 'settings.json'),
        JSON.stringify({ 'pi-teamwork': { multica: { binary } } }),
      );
      await writeFile(binary, `#!/usr/bin/env node
if (process.argv[2] === 'issue') {
  const size = process.argv[4] === 'overflow' ? 1024 : 60;
  const issue = { id: 'one', title: 'Large issue', status: 'todo', description: 'x'.repeat(size * 1024) };
  console.log(JSON.stringify(process.argv[3] === 'list' ? [issue] : issue));
}
`, { mode: 0o700 });
      await session.start(ctx);
      const tool = session.tools().find((item) => item.name === 'issue_get')!;
      const result = await session.execute(tool, 'get', { id: 'one' }, ctx);
      expect(result).toMatchObject({
        structuredContent: {
          issue: { id: 'one', title: 'Large issue', status: 'todo', truncated: true },
          truncated: true,
        },
      });
      expect(result).not.toHaveProperty('structuredContent.issue.description');
      const list = session.tools().find((item) => item.name === 'issue_list')!;
      expect(await session.execute(list, 'list', {}, ctx)).toMatchObject({
        structuredContent: { total: 1, truncated: true },
      });
      expect(await session.execute(tool, 'overflow', { id: 'overflow' }, ctx)).toHaveProperty('isError', true);
    } finally {
      await session.close();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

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
