import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { packagesToPack, selectRoam } from './roam-integration-matrix.mjs';
import { extensionPackageNames } from '../../tests/fixtures/extension-packages.ts';

test('every plugin has a case, including those outside the CLI matrix', () => {
  const all = selectRoam(['packages/shared/roam/extension/hooks.ts']);
  assert.deepEqual(all, extensionPackageNames);
  const related = {
    'pi-memory': ['pi-memory', 'pi-task-scheduler'],
    'pi-memory-mem0': ['pi-memory', 'pi-memory-mem0', 'pi-security'],
    'pi-security': ['pi-memory-mem0', 'pi-security', 'pi-task-scheduler'],
  };
  assert.deepEqual(selectRoam(['.github/workflows/roam-integration.yml']), all);
  for (const id of all) {
    const picked = selectRoam(['packages/' + id + '/package.json']);
    assert.deepEqual(picked, related[id] ?? [id]);
  }
});
test('filter docs, deduplicate packages and select the owners of changed tests', () => {
  assert.deepEqual(
    selectRoam(['README.md', 'packages/shared/README.md', 'packages/pi-goal/README.md']),
    [],
  );
  assert.deepEqual(
    selectRoam([
      'packages/pi-image-gen/src/index.ts',
      'packages/pi-image-gen/src/roam.ts',
      'tests/roam-telemetry.check.mjs',
    ]),
    ['pi-image-gen', 'pi-telemetry'],
  );
  assert.deepEqual(selectRoam(['tests/roam-media.check.mjs']), ['pi-image-gen', 'pi-video-gen']);
  assert.deepEqual(selectRoam(['packages/pi-lark/skills/a/SKILL.md']), ['pi-lark']);
  assert.deepEqual(selectRoam(['pnpm-lock.yaml']), extensionPackageNames);
  assert.deepEqual(selectRoam([], 'pi-goal'), ['pi-goal']);
  assert.throws(() => selectRoam([], 'unknown'));
});

test('Roam owns its gateway tests and packs only the cases and their fixtures', () => {
  assert.deepEqual(
    selectRoam(['.github/workflows/ci.yml', '.github/workflows/integration.yml']),
    [],
  );
  assert.deepEqual(selectRoam(['tests/roam-live.check.mjs']), ['pi-image-gen', 'pi-web-access']);
  assert.deepEqual(selectRoam(['tests/roam-local.mjs']), extensionPackageNames);
  assert.deepEqual(packagesToPack(['pi-goal']), ['@amaster.ai/pi-goal']);
  assert.deepEqual(packagesToPack(['pi-security']), [
    '@amaster.ai/pi-security',
    '@amaster.ai/pi-memory-mem0',
  ]);
});

test('only Roam Integration expands the selected plugins into separate checks', () => {
  const read = (name) => readFileSync(new URL('../workflows/' + name + '.yml', import.meta.url), 'utf8');
  const roam = read('roam-integration');
  assert.match(roam, /name: Extension E2E \(\$\{\{ matrix\.extension \}\}\)/);
  assert.match(roam, /extension: \$\{\{ fromJSON\(needs\.detect\.outputs\.packages\) \}\}/);
  assert.match(roam, /fail-fast: false/);
  assert.match(roam, /needs\.e2e\.result == 'success'/);
  assert.doesNotMatch(read('ci'), /roam-integration\.yml|matrix\.extension/);
});

test('gateway checks preserve spaces in the model argument', async () => {
  const { matchesToolCall } = await import('../../tests/roam-live.check.mjs');
  const value = 'a solid red square';
  const match = (code) => matchesToolCall(code, 'tools.image', 'prompt', value);
  assert(match("return await tools.image({ prompt: 'a solid red square' });"));
  assert(!match('return await tools.image({"prompt":"asolidredsquare"})'));
  assert(!match('return await tools.image({"prompt":"a  solid red square"})'));
  assert(!match('return await tools.other({"prompt":"a solid red square"})'));
});
