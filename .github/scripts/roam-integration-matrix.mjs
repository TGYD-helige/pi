import { authorizationPlugins } from '../../tests/fixtures/roam-authorization.mjs';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { fullMatrix, integrationChanges, selectIntegrationMatrix } from './integration-matrix.mjs';
import { extensionPackageNames } from '../../tests/fixtures/extension-packages.ts';

const matrix = extensionPackageNames.map((extension) => ({ extension }));
// Matrix selection runs before dependency installation. Use the same manifests as the bundler.
const consumers = extensionPackageNames.map((id) => {
  const manifest = JSON.parse(readFileSync(new URL(`../../packages/${id}/package.json`, import.meta.url), 'utf8'));
  const { commandPolicies = [], producers = [] } = manifest.roamDependencies ?? {};
  const bundled = extensionPackageNames.filter((name) => manifest.devDependencies?.[`@amaster.ai/${name}`] === 'workspace:*');
  return { id, commandPolicies, producers, bundled };
});

const owners = {
  'tests/roam-media.check.mjs': ['pi-image-gen', 'pi-video-gen'],
  'tests/roam-wecom.check.mjs': ['pi-channels'],
  'tests/roam-telemetry.check.mjs': ['pi-telemetry'],
  'tests/roam-authorization.check.mjs': Object.keys(authorizationPlugins),
  'tests/roam-documents.check.mjs': ['pi-channels'],
  'tests/roam-live.check.mjs': [...new Set(fullMatrix.map((row) => row.extension))],
  'tests/roam-extensions.check.mjs': [
    'pi-browser-use',
    'pi-computer-use',
    'pi-dingtalk',
    'pi-goal',
    'pi-teamwork',
    'pi-web-access',
    'pi-wecom',
  ],
};

export function selectRoam(files, requested = '') {
  if (requested === 'all') return extensionPackageNames;
  if (requested) {
    if (!extensionPackageNames.includes(requested)) throw Error('Unknown plugin: ' + requested);
    return [requested];
  }
  const paths = files.flatMap((file) => {
    if (owners[file]) return owners[file].map((id) => 'packages/' + id + '/');
    if (/\.(md|mdx)$/i.test(file) && !file.includes('/skills/')) return [];
    return file === '.github/workflows/integration.yml' ? [] : [file];
  });
  const forceAll = paths.some(
    (file) =>
      /^\.github\/(workflows\/roam-integration\.yml|scripts\/(roam-integration-matrix(\.test)?|roam-e2e)\.mjs)$/.test(
        file,
      ) ||
      /^tests\/(roam-.*\.mjs|fixtures\/roam-authorization\.mjs|fixtures\/extension-packages\.ts)$/.test(
        file,
      ),
  );
  const selected = new Set(
    selectIntegrationMatrix(paths, { matrix, forceAll }).map((row) => row.extension),
  );
  for (const { id, commandPolicies, producers, bundled } of consumers) {
    for (const file of paths) {
      const [, pkg, path] = /^packages\/(pi-[^/]+)\/(.*)$/.exec(file) ?? [];
      if (!pkg) continue;
      if (commandPolicies.includes(pkg) && path === 'src/command-policy.ts') selected.add(id);
      if (bundled.includes(pkg) && (path.startsWith('src/') || path === 'package.json')) selected.add(id);
      if (producers.includes(pkg) && path === 'src/roam.ts') selected.add(id);
    }
  }
  // A policy or memory change can affect a scenario owned by another plugin.
  for (const [owner, plugins] of Object.entries(authorizationPlugins)) {
    if (plugins.some((id) => paths.some((path) => path.startsWith('packages/' + id + '/'))))
      selected.add(owner);
  }
  return extensionPackageNames.filter((id) => selected.has(id));
}

export function roamJobs(selected, { offline = false, passed = [] } = {}) {
  return selected.flatMap((extension) => {
    const tasks = fullMatrix.filter((row) => row.extension === extension && row.scenario !== 'session');
    const local = !passed.includes(extension);
    if (offline || !tasks.length) return local ? [{ extension, local, live: false }] : [];
    return tasks.map((row, i) => ({ ...row, local: local && i === 0, live: true }));
  });
}

export function packagesToPack(selected) {
  const packages = new Set(selected);
  // Stage B always loads the packed telemetry plugin.
  packages.add('pi-telemetry');
  for (const id of selected) {
    for (const dependency of authorizationPlugins[id] ?? []) packages.add(dependency);
    if (id === 'pi-image-gen') packages.add('pi-video-gen');
    if (id === 'pi-video-gen') packages.add('pi-image-gen');
  }
  return [...packages].map((id) => '@amaster.ai/' + id);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { files, forceAll } = integrationChanges();
  const selected = selectRoam(files, process.env.ROAM_PACKAGE || (forceAll ? 'all' : ''));
  const jobs = roamJobs(selected, {
    offline: process.env.ROAM_OFFLINE === 'true',
    passed: JSON.parse(process.env.ROAM_PASSED || '[]'),
  });
  console.log('Roam E2E:', selected.join(', ') || 'no affected plugins');
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        'packages=' + JSON.stringify(selected),
        'pack=' + packagesToPack(selected).join(' '),
        'jobs=' + JSON.stringify(jobs),
        'live=' + JSON.stringify(jobs.some((row) => row.live)),
        '',
      ].join('\n'),
    );
  }
}
