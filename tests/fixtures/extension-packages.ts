import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const packagesDir = resolve(import.meta.dirname, '../../packages');
export const extensionPackageNames = globSync('pi-*/package.json', { cwd: packagesDir })
  .map(dirname)
  .sort();

export function extensionSourcePaths(packageName: string): string[] {
  const packageDir = join(packagesDir, packageName);
  const { pi } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const entries: string[] = pi?.extensions;
  assert.deepEqual(entries, ['./dist/index.js'], `${packageName} must use ./dist/index.js`);

  return [join(packageDir, 'src/index.ts')];
}
