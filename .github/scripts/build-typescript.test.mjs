import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

const script = fileURLToPath(new URL('./build-typescript.mjs', import.meta.url));

test('builds Work entries only after workspace projects compile without shell expansion', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'pi-typescript-build-'));
  try {
    const projects = ['pi-fixture', 'package with spaces'];
    for (const name of projects) {
      const directory = path.join(cwd, 'packages', name);
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { composite: true, outDir: 'dist', types: [] },
        files: ['index.ts'],
      }));
      writeFileSync(path.join(directory, 'index.ts'), 'export const answer: number = 42;');
    }

    const root = path.join(cwd, 'packages/pi-fixture');
    const work = path.join(root, 'dist/roam');
    const shared = fileURLToPath(new URL('../../packages/shared', import.meta.url));
    mkdirSync(path.join(root, 'node_modules/@amaster.ai'), { recursive: true });
    mkdirSync(path.join(cwd, 'packages/shared'));
    symlinkSync(path.join(shared, 'node_modules'), path.join(cwd, 'packages/shared/node_modules'), 'junction');
    symlinkSync(shared, path.join(root, 'node_modules/@amaster.ai/pi-shared'), 'junction');
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: '@amaster.ai/pi-fixture', version: '1.0.0', chord: { plugins: ['dist/roam'] },
    }));
    mkdirSync(path.join(root, 'src'));
    writeFileSync(path.join(root, 'src/roam.ts'), 'export const profile = {}; export function registerFeature() {}');

    const run = () => spawnSync(process.execPath, [script, '--pretty', 'false'], {
      cwd,
      encoding: 'utf8',
    });
    const success = run();
    assert.equal(success.status, 0, success.stdout + success.stderr);
    for (const name of projects) {
      assert.match(readFileSync(path.join(cwd, 'packages', name, 'dist/index.d.ts'), 'utf8'), /answer: number/);
    }

    assert.equal(JSON.parse(readFileSync(path.join(work, 'plugin.json'), 'utf8')).name, 'pi-fixture');
    assert.ok(readFileSync(path.join(work, 'program.ts'), 'utf8').length > 0);

    rmSync(work, { recursive: true });
    writeFileSync(path.join(cwd, 'packages/package with spaces/index.ts'), 'export const answer: number = "wrong";');
    const failure = run();
    assert.notEqual(failure.status, 0);
    assert.match(failure.stdout + failure.stderr, /TS2322/);
    assert.equal(existsSync(work), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
