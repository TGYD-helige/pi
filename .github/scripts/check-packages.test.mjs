import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { replaceSkills } from '../../packages/pi-dingtalk/scripts/fetch-skills.mjs';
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

test('a failed DingTalk refresh requires and preserves a cached skill', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-dingtalk-refresh-'));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  const script = join(root, 'scripts/fetch-skills.mjs');
  copyFileSync(new URL('../../packages/pi-dingtalk/scripts/fetch-skills.mjs', import.meta.url), script);
  const refresh = () =>
    execFileSync(process.execPath, [script], { env: { ...process.env, PATH: root }, stdio: 'pipe' });
  assert.throws(refresh, { status: 1 });
  mkdirSync(join(root, 'skills/dingtalk-chat'), { recursive: true });
  assert.throws(refresh, { status: 1 });

  const skill = join(root, 'skills/dingtalk-chat/SKILL.md');
  writeFileSync(skill, '# Cached chat skill');
  refresh();
  assert.equal(readFileSync(skill, 'utf8'), '# Cached chat skill');
});

test('a failed skill directory replacement restores the cached DingTalk skills', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-dingtalk-swap-'));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const destination = join(root, 'skills');
  mkdirSync(join(destination, 'dingtalk-chat'), { recursive: true });
  const skill = join(destination, 'dingtalk-chat/SKILL.md');
  writeFileSync(skill, 'cached');
  assert.throws(() => replaceSkills(join(root, 'missing'), destination), { code: 'ENOENT' });
  assert.equal(readFileSync(skill, 'utf8'), 'cached');
});
