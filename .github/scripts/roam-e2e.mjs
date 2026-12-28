import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { join } from 'node:path';
import { extensionPackageNames } from '../../tests/fixtures/extension-packages.ts';

// Git Bash tar interprets drive letters as remote hosts. Use Windows bsdtar in child checks too.
if (process.platform === 'win32')
  process.env.PATH = join(process.env.SystemRoot, 'System32') + ';' + process.env.PATH;

const [sdk, packs, id] = process.argv.slice(2);
assert(extensionPackageNames.includes(id), 'Expected a plugin name');
function archive(name) {
  const files = globSync('amaster.ai-' + name + '-[0-9]*.tgz', { cwd: packs });
  assert.equal(files.length, 1, name);
  return join(packs, files[0]);
}
function run(...args) {
  console.log('Running', ...args);
  execFileSync(process.execPath, args, {
    stdio: 'inherit',
    timeout: process.argv[5] === '--live' ? 540_000 : 180_000,
  });
}
function local(scenario) {
  run('tests/roam-local.mjs', sdk, archive(id), scenario);
}

// Restore CLI and media test imports from the exact archives validated by Build.
function restore(name, dir = name) {
  execFileSync('tar', [
    '-xzf',
    archive(name),
    '-C',
    join('packages', dir),
    '--strip-components=1',
    'package/dist',
  ]);
}
restore('pi-shared', 'shared');
if (process.argv[5] === '--live') {
  run('tests/roam-local.mjs', sdk, archive(id), 'live', id, process.argv[6], archive('pi-telemetry'));
  process.exit(0);
}
switch (id) {
  case 'pi-memory':
  case 'pi-security':
  case 'pi-task-scheduler':
  case 'pi-memory-mem0':
    run('tests/roam-authorization.check.mjs', sdk, packs, id);
    break;
  case 'pi-telemetry':
    run('tests/roam-telemetry.check.mjs', sdk, packs);
    break;
  case 'pi-channels':
    restore(id);
    run('--test', 'tests/roam-wecom.check.mjs');
    run('tests/roam-documents.check.mjs', sdk);
    local('wecom');
    local('feishu');
    break;
  case 'pi-image-gen':
  case 'pi-video-gen':
    if (id === 'pi-video-gen' || !process.argv.includes('--video-selected')) {
      for (const media of ['pi-image-gen', 'pi-video-gen']) {
        execFileSync('tar', [
          '-xzf',
          archive(media),
          '-C',
          join('packages', media),
          '--strip-components=1',
          'package/dist',
          'package/roam/dist',
        ]);
      }
      run('--test', 'tests/roam-media.check.mjs');
    }
    local(id === 'pi-image-gen' ? 'image' : 'video');
    break;
  case 'pi-attachments':
    local('attachments');
    break;
  case 'pi-lark':
    local('lark');
    break;
  default:
    local(id);
}
