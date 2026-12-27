import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, symlink, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { buildRoamExtension } from '../packages/shared/roam/extension/build.mjs';
import { createSession } from '../packages/shared/roam/extension/machine.ts';

const profile = vi.hoisted(() => ({ models: 'allowed' as string | true }));
const program = vi.hoisted(() => ({ bootstrap: '', source: '' }));
vi.mock('./program.ts', () => program);
vi.mock('./identity.ts', () => ({ id: 'fixture', profile, frameLimit: 12000000 }));
vi.mock('./model-parameters.ts', () => ({}));
vi.mock('@earendil-works/pi-roam/v1', () => ({
  withAbortSignal: (abortSignal: AbortSignal) => ({ abortSignal }),
  awaitWithContext: (promise: Promise<unknown>) => promise,
}));

describe('Work model access', () => {
  it.each([
    'allowed',
    true,
  ] as const)('isolates concurrent tool catalogs and preserves background access for models=%s', async (mode) => {
    profile.models = mode;
    const home = await mkdtemp(join(tmpdir(), 'pi-shared-models-'));
    const root = join(home, 'fixture');
    const ctx = { abortSignal: AbortSignal.timeout(10000) } as never;
    const starter = {
      async start(
        _env: unknown,
        { argv, onStdout }: { argv: string[]; onStdout: (chunk: Buffer) => void },
      ) {
        const child = spawn(process.execPath, argv.slice(1), {
          cwd: home,
          env: { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: home },
        });
        child.stdout.on('data', onStdout);
        return {
          write: (data: Buffer) => child.stdin.write(data),
          closeStdin: () => child.stdin.end(),
          close: () => child.kill(),
          exited: once(child, 'exit'),
        };
      },
    };
    const session = createSession(
      starter as never,
      {} as never,
      'test',
      async () => {},
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
    );
    try {
      await mkdir(join(root, 'src'), { recursive: true });
      await symlink(resolve('packages/shared'), join(home, 'shared'), 'junction');
      await mkdir(join(root, 'node_modules/@amaster.ai'), { recursive: true });
      await symlink(
        resolve('packages/shared'),
        join(root, 'node_modules/@amaster.ai/pi-shared'),
        'junction',
      );
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'fixture', version: '1.0.0', chord: { plugins: ['dist/roam'] } }),
      );
      await writeFile(
        join(root, 'src/roam.ts'),
        `
export const profile = { authorize: true, models: ${JSON.stringify(mode)} };
export function registerFeature(host) {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  let background;
  host.listen('input', (_,ctx) => {
    background = ready.then(() => ctx.modelRegistry.streamSimple(
      {provider:'test', id:'background'}, {messages:[]}, {}
    ).result());
  });
  for (const name of ['allowed', 'other']) host.tool({
    name, description: 'test', parameters: { type: 'object', properties: {} },
    async execute(call, args, signal, update, ctx) {
      if (call === 'first') await ready;
      if (call === 'second') {
        release();
        if (background) await background;
      }
      const registry = ctx.modelRegistry;
      const ids = registry.getAll().map(model => model.id);
      const response = await registry.streamSimple(
        { provider: 'test', id: call }, { messages: [] }, { signal },
      ).result();
      return { content: [], details: { ids, stop: response.stopReason } };
    },
  });
}`,
      );
      await buildRoamExtension(root);
      const dir = join(root, 'dist/roam');
      await access(join(dir, 'web.ts'));
      Object.assign(program, createRequire(import.meta.url)(join(dir, 'program.ts')));
      await session.start(ctx);
      const calls: string[] = [];
      function registry(call: string) {
        const model = { provider: 'test', id: call };
        const models = {
          getModels: () => [model],
          getModel: () => model,
          streamSimple: () => {
            calls.push(call);
            return { result: async () => ({ role: 'assistant', content: [], stopReason: 'stop' }) };
          },
        };
        return models as never;
      }
      if (mode === true) {
        session.useModels(registry('background'));
        await session.input('test', undefined, [], ctx);
      }
      function run(name: string, call: string) {
        return session.execute({ name } as never, call, {}, ctx, registry(call));
      }
      const [first, second] = await Promise.all([
        run('allowed', 'first'),
        run('allowed', 'second'),
      ]);
      expect(first).toMatchObject({ details: { ids: ['first'], stop: 'stop' } });
      expect(second).toMatchObject({ details: { ids: ['second'], stop: 'stop' } });
      if (mode === true) expect(calls.sort()).toEqual(['background', 'first', 'second']);
      else {
        expect(await run('other', 'third')).toMatchObject({ details: { ids: [], stop: 'error' } });
        expect(calls.sort()).toEqual(['first', 'second']);
      }
    } finally {
      await session.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 15000);
});
