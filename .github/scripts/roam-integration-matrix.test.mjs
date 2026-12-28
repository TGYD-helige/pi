import assert from 'node:assert/strict';
import { test } from 'vitest';
import { selectRoam } from './roam-integration-matrix.mjs';
import { extensionPackageNames } from '../../tests/fixtures/extension-packages.ts';

test('every plugin has a case, including those outside the CLI matrix', () => {
  const all = selectRoam(['packages/shared/roam/extension/hooks.ts']);
  assert.deepEqual(all, extensionPackageNames);
  const related = {
    'pi-memory': ['pi-memory', 'pi-task-scheduler'],
    'pi-memory-mem0': ['pi-memory', 'pi-memory-mem0', 'pi-security'],
    'pi-security': ['pi-memory-mem0', 'pi-security', 'pi-task-scheduler'],
  };
  assert.deepEqual(selectRoam(['.github/workflows/ci.yml']), all);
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
