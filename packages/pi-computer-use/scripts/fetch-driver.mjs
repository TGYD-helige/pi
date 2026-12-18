#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateToolManifest, hostDriverTarget } from './generate-tool-manifest.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const release = JSON.parse(readFileSync(join(packageRoot, 'driver-release.json'), 'utf8'));
const target = process.argv[2] ?? hostDriverTarget;
const artifact = release.targets[target];
if (!artifact) throw new Error(`Unsupported Cua Driver target: ${target}`);

const work = mkdtempSync(join(tmpdir(), `pi-cua-driver-${target}-`));
try {
  const staged = join(work, 'bin');
  mkdirSync(staged);
  if (target === 'darwin-universal') {
    if (process.platform !== 'darwin') throw new Error('The universal Driver requires a macOS build host.');
    const repo = join(work, 'source');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'fetch', '--depth=1', 'https://github.com/trycua/cua.git', artifact.commit], { stdio: 'inherit' });
    execFileSync('bash', [join(packageRoot, 'macos/build.sh'), repo, staged], { stdio: 'inherit' });
  } else {
    await unpackRelease(staged);
  }
  writeFileSync(join(staged, '.version'), release.tag + '\n');
  if (target === hostDriverTarget) generateToolManifest(staged, target, release.version);
  const packageBin = join(packageRoot, 'platforms', `cua-driver-${target}`, 'bin');
  rmSync(packageBin, { recursive: true, force: true });
  mkdirSync(packageBin, { recursive: true });

  cpSync(staged, packageBin, { recursive: true });
  process.stdout.write(packageBin + '\n');
} finally {
  rmSync(work, { recursive: true, force: true });
}

async function unpackRelease(packageBin) {
  const archive = join(work, artifact.asset);
  const response = await fetch(`https://github.com/trycua/cua/releases/download/${release.tag}/${artifact.asset}`);
  if (!response.ok) throw new Error(`Cua Driver download failed (${response.status}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== artifact.sha256) throw new Error(`Cua Driver checksum mismatch for ${target}.`);
  writeFileSync(archive, bytes);

  const unpacked = join(work, 'unpacked');
  mkdirSync(unpacked);
  if (artifact.asset.endsWith('.zip')) {
    if (process.platform === 'win32') {
      execFileSync('powershell.exe', [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Expand-Archive -LiteralPath $env:CUA_ARCHIVE -DestinationPath $env:CUA_UNPACKED',
      ], { env: { ...process.env, CUA_ARCHIVE: archive, CUA_UNPACKED: unpacked } });
    } else {
      execFileSync('unzip', ['-q', archive, '-d', unpacked]);
    }
  } else {
    execFileSync('tar', ['-xf', artifact.asset, '-C', 'unpacked'], { cwd: work });
  }

  const sourceRoot = join(unpacked, readdirSync(unpacked)[0]);
  const entries = target.startsWith('win32-')
    ? ['cua-driver.exe', 'cua-driver-uia.exe', 'cua-cursor-theme.exe']
    : ['cua-driver', 'cua-cursor-theme', 'wayland-helper'];
  for (const entry of entries) cpSync(join(sourceRoot, entry), join(packageBin, basename(entry)), { recursive: true });
}
