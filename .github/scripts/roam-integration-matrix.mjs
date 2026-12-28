import { authorizationPlugins } from '../../tests/fixtures/roam-authorization.mjs';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { changedFiles, fullMatrix, selectIntegrationMatrix } from './integration-matrix.mjs';
import { extensionPackageNames } from '../../tests/fixtures/extension-packages.ts';

const matrix = extensionPackageNames.map((extension) => ({ extension }));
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
      /^\.github\/(workflows\/roam-integration\.yml|scripts\/(roam-integration-matrix(\.test)?|build-typescript|roam-e2e|check-packages)\.mjs)$/.test(
        file,
      ) ||
      /^tests\/(roam-.*\.mjs|fixtures\/roam-authorization\.mjs|fixtures\/extension-packages\.ts)$/.test(
        file,
      ),
  );
  const selected = new Set(
    selectIntegrationMatrix(paths, { matrix, forceAll }).map((row) => row.extension),
  );
  // A policy or memory change can affect a scenario owned by another plugin.
  for (const [owner, plugins] of Object.entries(authorizationPlugins)) {
    if (plugins.some((id) => paths.some((path) => path.startsWith('packages/' + id + '/'))))
      selected.add(owner);
  }
  return extensionPackageNames.filter((id) => selected.has(id));
}

export function roamJobs(selected) {
  return selected.flatMap((extension) => {
    const tasks = fullMatrix.filter((row) => row.extension === extension && row.scenario !== 'session');
    if (!tasks.length) return [{ extension, local: true, live: false }];
    return tasks.map((row, i) => ({ ...row, local: i === 0, live: true }));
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
  const {
    INTEGRATION_BASE_SHA: base,
    INTEGRATION_HEAD_SHA: head,
    GITHUB_EVENT_NAME: event,
    ROAM_PACKAGE,
  } = process.env;
  const all = !base || !head || /^0+$/.test(base);
  const selected = selectRoam(
    all ? [] : changedFiles(base, head, event),
    ROAM_PACKAGE || (all ? 'all' : ''),
  );
  const jobs = roamJobs(selected);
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
