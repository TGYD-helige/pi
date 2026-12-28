import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { checkManifest } from './check-packages.mjs';

test('packed entries are mandatory even when discovery fields disappear', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-package-check-'));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const manifest = {
    name: '@amaster.ai/pi-fixture',
    version: '1.0.0',
    pi: { extensions: ['./dist/index.js'] },
    chord: { plugins: ['dist/roam'] },
  };
  mkdirSync(join(root, 'dist/roam'), { recursive: true });
  for (const field of ['pi', 'chord'])
    assert.throws(
      () => checkManifest(root, 'pi-fixture', { ...manifest, [field]: undefined }),
      new RegExp(field),
    );
  assert.throws(() => checkManifest(root, 'pi-fixture', manifest), /index.js/);
  writeFileSync(join(root, 'dist/index.js'), '');
  assert.throws(() => checkManifest(root, 'pi-fixture', manifest), /roam/);
  assert.throws(
    () => checkManifest(root, 'pi-fixture', { ...manifest, chord: { plugins: ['dist/roma'] } }),
    /roma/,
  );
});

test('DingTalk ships fallback skills even without pi.skills', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-dingtalk-pack-'));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const id = 'pi-dingtalk';
  const manifest = {
    name: '@amaster.ai/' + id,
    version: '1.0.0',
    pi: { extensions: ['./dist/index.js'] },
    chord: { plugins: ['dist/roam'] },
  };
  mkdirSync(join(root, 'dist/roam'), { recursive: true });
  writeFileSync(join(root, 'dist/index.js'), '');
  for (const entry of ['plugin.ts', 'worker.ts', 'server.ts', 'package.json'])
    writeFileSync(join(root, 'dist/roam', entry), '');
  writeFileSync(join(root, 'dist/roam/plugin.json'), JSON.stringify({ name: id, version: manifest.version }));
  assert.throws(() => checkManifest(root, id, manifest), /DingTalk/);
  mkdirSync(join(root, 'skills/dingtalk-chat'), { recursive: true });
  writeFileSync(join(root, 'skills/dingtalk-chat/SKILL.md'), '# Chat');
  checkManifest(root, id, manifest);
});
