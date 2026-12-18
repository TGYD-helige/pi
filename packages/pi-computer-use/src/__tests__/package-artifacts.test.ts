import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSkillsFromDir } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRoot = join(packageRoot, '..', '..');
const platformsRoot = join(packageRoot, 'platforms');
const mainPackage = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
  files: string[];
  scripts: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  pi: { skills: string[] };
};
const release = JSON.parse(readFileSync(join(packageRoot, 'driver-release.json'), 'utf8')) as {
  version: string;
  tag: string;
  targets: Record<string, { asset: string; sha256: string } | { commit: string }>;
};
const targets = [
  { suffix: 'darwin-universal', os: 'darwin', cpu: undefined },
  { suffix: 'linux-arm64', os: 'linux', cpu: 'arm64', libc: ['glibc'] },
  { suffix: 'linux-x64', os: 'linux', cpu: 'x64', libc: ['glibc'] },
  { suffix: 'win32-arm64', os: 'win32', cpu: 'arm64' },
  { suffix: 'win32-x64', os: 'win32', cpu: 'x64' },
] as const;
const preparedForRelease = targets.some(({ suffix }) => {
  const pkg = JSON.parse(
    readFileSync(join(platformsRoot, `cua-driver-${suffix}`, 'package.json'), 'utf8'),
  ) as { cuaDriverVersion?: string };
  return pkg.cuaDriverVersion !== undefined;
});
const preparedPackageVersion = preparedForRelease
  ? JSON.parse(
      readFileSync(join(platformsRoot, `cua-driver-${targets[0].suffix}`, 'package.json'), 'utf8'),
    ).version
  : undefined;

describe('pi-computer-use package artifacts', () => {
  it('ships a discoverable desktop skill through the package manifest', () => {
    const result = loadSkillsFromDir({
      dir: join(packageRoot, mainPackage.pi.skills[0]!),
      source: 'package',
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.skills.map((skill) => skill.name)).toEqual(['computer-use']);
    expect(result.skills[0]?.disableModelInvocation).toBe(false);
    expect(mainPackage.files).toContain('skills');
  });

  it('installs Cua Driver through platform-specific optional packages', () => {
    expect(mainPackage.files).not.toContain('bin');
    expect(mainPackage.scripts.postinstall).toBeUndefined();
    expect(mainPackage.optionalDependencies).toEqual(
      Object.fromEntries(
        targets.map(({ suffix }) => [
          `@amaster.ai/pi-computer-use-cua-driver-${suffix}`,
          'workspace:*',
        ]),
      ),
    );
  });

  for (const target of targets) {
    it(`publishes only the ${target.suffix} Cua Driver runtime`, () => {
      const pkg = JSON.parse(
        readFileSync(join(platformsRoot, `cua-driver-${target.suffix}`, 'package.json'), 'utf8'),
      ) as {
        name: string;
        version: string;
        cuaDriverVersion?: string;
        cuaDriverToolManifest?: string;
        os: string[];
        cpu?: string[];
        libc?: string[];
        files: string[];
        publishConfig: { executableFiles: string[] };
      };
      const source = readFileSync(
        join(platformsRoot, `cua-driver-${target.suffix}`, 'SOURCE.md'),
        'utf8',
      );
      const artifact = release.targets[target.suffix]!;
      expect(source).toContain(release.tag);
      if ('commit' in artifact) {
        expect(target.suffix).toBe('darwin-universal');
        expect(source).toContain(artifact.commit);
        expect(pkg.publishConfig.executableFiles).toEqual(['./bin/cua-driver']);
      } else {
        expect(source).toContain(artifact.asset);
        expect(source).toContain(artifact.sha256);
      }
      expect(pkg.name).toBe(`@amaster.ai/pi-computer-use-cua-driver-${target.suffix}`);
      expect(pkg.version).toBe(preparedPackageVersion ?? '0.1.0');
      expect(pkg.version).toMatch(/^0\.1\.\d+$/);
      expect(pkg.cuaDriverVersion).toBe(preparedForRelease ? release.version : undefined);
      expect(pkg.cuaDriverToolManifest).toBe(preparedForRelease ? '1' : undefined);
      expect(pkg.os).toEqual([target.os]);
      expect(pkg.cpu).toEqual(target.cpu ? [target.cpu] : undefined);
      expect(pkg.libc).toEqual('libc' in target ? target.libc : undefined);
      expect(pkg.files).toEqual(['bin', 'LICENSE.md', 'SOURCE.md']);
      expect(pkg.publishConfig.executableFiles.length).toBeGreaterThan(0);
    });
  }

  it('publishes platform runtimes before the main package', () => {
    const runtimeWorkflow = readFileSync(
      join(repoRoot, '.github', 'workflows', 'cua-driver-publish.yml'),
      'utf8',
    );
    const publishWorkflow = readFileSync(
      join(repoRoot, '.github', 'workflows', 'npm-publish.yml'),
      'utf8',
    );
    expect(runtimeWorkflow).toContain('workflow_call');
    expect(runtimeWorkflow).not.toContain('push:');
    expect(runtimeWorkflow).toContain('scripts/fetch-driver.mjs');
    expect(runtimeWorkflow).toContain('resolve-cua-driver-package-version.mjs');
    expect(runtimeWorkflow).toContain(
      'npm pkg set version="$package_version" cuaDriverVersion="$driver_version" cuaDriverToolManifest=1',
    );
    expect(runtimeWorkflow).toContain('npm pack');
    expect(runtimeWorkflow).toContain('package/bin/tools.json');
    expect(runtimeWorkflow).not.toContain('pnpm/action-setup');
    expect(runtimeWorkflow).toContain('npm publish');
    expect(publishWorkflow).toContain('publish_cua_driver');
    expect(publishWorkflow).toContain('uses: ./.github/workflows/cua-driver-publish.yml');
    expect(publishWorkflow).toContain('Verify native platform packages are published');
    expect(publishWorkflow).toContain('resolve-cua-driver-package-version.mjs');
    expect(publishWorkflow).toContain(
      'npm pkg set version="$package_version" cuaDriverVersion="$driver_version" cuaDriverToolManifest=1',
    );
    expect(publishWorkflow).toContain('driver-release.json');
  });
});
