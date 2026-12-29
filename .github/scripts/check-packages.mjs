import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const json = (file) => JSON.parse(readFileSync(file, 'utf8'));

export function checkManifest(root, id, pkg) {
  function file(path) {
    const target = resolve(root, path);
    assert(
      target.startsWith(root + sep) && statSync(target, { throwIfNoEntry: false })?.isFile(),
      id + ' missing ' + path,
    );
    return target;
  }
  function checkExports(value) {
    if (typeof value === 'string') file(value);
    else for (const target of Object.values(value ?? {})) checkExports(target);
  }
  checkExports(pkg.exports);
  checkExports(pkg.bin);
  for (const field of ['main', 'types']) if (pkg[field]) file(pkg[field]);
  for (const group of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const spec of Object.values(pkg[group] ?? {}))
      assert(!spec.startsWith('workspace:'), id + ': unresolved ' + spec);
  }
  if (!id.startsWith('pi-')) return;
  assert.equal(pkg.name, '@amaster.ai/' + id);
  assert.deepEqual(pkg.pi?.extensions, ['./dist/index.js'], id + ': pi.extensions');
  assert(
    Array.isArray(pkg.chord?.plugins) && pkg.chord.plugins.length === 1,
    id + ': chord.plugins',
  );
  file(pkg.pi.extensions[0]);
  const [dir] = pkg.chord.plugins;
  const plugin = json(file(join(dir, 'plugin.json')));
  assert.equal(plugin.name, id);
  assert.equal(plugin.version, pkg.version);
  for (const facet of ['plugin.ts', 'worker.ts', 'server.ts', 'package.json'])
    file(join(dir, facet));
  if (pkg.pi.image) file(pkg.pi.image.split('/').at(-1));
  for (const path of pkg.pi.skills ?? [])
    assert(globSync(join(path, '**/SKILL.md'), { cwd: root }).length, id + ': missing skills');
  if (id === 'pi-dingtalk')
    assert(globSync('skills/dingtalk-*/SKILL.md', { cwd: root }).length, 'Missing DingTalk skills');
  if (id === 'pi-lark') {
    for (const skill of ['lark-im', 'lark-shared']) file(join('skills', skill, 'SKILL.md'));
  }
  if (id === 'pi-wecom')
    assert(
      globSync('skills/wecomcli-*/SKILL.md', { cwd: root }).length,
      'Missing WeCom CLI skills',
    );
}

function checkPackages() {
  const temp = mkdtempSync(join(tmpdir(), 'pi-package-test-'));
  const packs = resolve(process.argv[2] ?? join(temp, 'packs'));
  mkdirSync(packs, { recursive: true });
  try {
    const requested = new Set(process.argv.slice(3));
    const installed = new Map();
    for (const path of globSync('packages/*/package.json').sort()) {
      const source = dirname(path);
      const { name, version } = json(path);
      if (requested.size && !requested.has(name)) continue;
      const id = source.split(sep).at(-1);
      const archive = join(packs, name.slice(1).replace('/', '-') + '-' + version + '.tgz');
      console.log('Checking', name);
      execFileSync('pnpm', ['--dir', source, 'pack', '--pack-destination', packs], {
        stdio: ['ignore', 'ignore', 'inherit'],
      });
      const root = join(temp, id);
      mkdirSync(root);
      execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', root]);
      const pkg = json(join(root, 'package.json'));
      assert.equal(pkg.name, name);
      assert.equal(pkg.version, version);
      checkManifest(root, id, pkg);
      installed.set(name, { root, pkg, source });
    }
    for (const name of requested) assert(installed.has(name), 'Unknown package: ' + name);
    // Prefer the checked archives. A partial release uses the workspace for unchanged dependencies.
    for (const { root, pkg, source } of installed.values()) {
      for (const name of Object.keys({
        ...pkg.dependencies,
        ...pkg.peerDependencies,
        ...pkg.optionalDependencies,
      })) {
        const from = installed.get(name)?.root ?? resolve(source, 'node_modules', name);
        if (
          !existsSync(from) &&
          (pkg.optionalDependencies?.[name] || pkg.peerDependenciesMeta?.[name]?.optional)
        )
          continue;
        assert(existsSync(from), pkg.name + ': missing ' + name);
        const dest = join(root, 'node_modules', name);
        mkdirSync(dirname(dest), { recursive: true });
        symlinkSync(from, dest, 'junction');
      }
    }
    for (const { root, pkg } of installed.values()) {
      if (!pkg.pi) continue;
      execFileSync(
        process.execPath,
        [resolve('.github/scripts/performance/runtime.mjs'), '--import', root],
        { cwd: temp, timeout: 30000, stdio: ['ignore', 'ignore', 'inherit'] },
      );
    }
    console.log('Verified', installed.size, 'packed packages');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) checkPackages();
