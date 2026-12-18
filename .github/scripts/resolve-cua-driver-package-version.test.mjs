import assert from 'node:assert/strict';
import { test } from 'vitest';
import { selectCuaDriverPackageVersion } from './resolve-cua-driver-package-version.mjs';

test('keeps Cua Driver platform packages on their own patch version line', () => {
  const releases = [
    { version: '0.1.0', cuaDriverVersion: 'previous-driver' },
    { version: '9.9.9', cuaDriverVersion: 'current-driver' },
  ];

  assert.equal(selectCuaDriverPackageVersion('0.1.0', 'current-driver', releases), '0.1.1');
  assert.equal(
    selectCuaDriverPackageVersion('0.1.0', 'current-driver', [
      ...releases,
      { version: '0.1.1', cuaDriverVersion: 'current-driver', cuaDriverToolManifest: '1' },
    ]),
    '0.1.1',
  );
  assert.equal(
    selectCuaDriverPackageVersion('0.1.0', 'current-driver', [
      ...releases,
      { version: '0.1.1', cuaDriverVersion: 'current-driver' },
    ]),
    '0.1.2',
  );
  assert.equal(
    selectCuaDriverPackageVersion('0.1.0', 'next-driver', [
      ...releases,
      { version: '0.1.1', cuaDriverVersion: 'current-driver' },
    ]),
    '0.1.2',
  );
});

test('never reuses a package from a different native build of the same Driver', () => {
  const original = { version: '0.1.3', cuaDriverVersion: '0.65.0', cuaDriverToolManifest: '1' };
  const guarded = { ...original, version: '0.1.4', cuaDriverBuild: 'guard-v1' };
  assert.equal(selectCuaDriverPackageVersion('0.1.0', '0.65.0', [original], 'guard-v1'), '0.1.4');
  assert.equal(selectCuaDriverPackageVersion('0.1.0', '0.65.0', [guarded], 'guard-v1'), '0.1.4');
  assert.equal(selectCuaDriverPackageVersion('0.1.0', '0.65.0', [guarded], 'guard-v2'), '0.1.5');
});
