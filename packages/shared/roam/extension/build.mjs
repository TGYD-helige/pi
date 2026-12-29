import { existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { cp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { basename, join, resolve, relative, sep } from 'node:path';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const source = (file) => new URL(file, import.meta.url);
const read = (file) => readFile(source(file), 'utf8');

// The entry may import Work-only dependencies. Read its literal capabilities without running it.
export function readProfile(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const invalid = () => {
    throw Error(`${file}: expected export const profile with literal Work capabilities`);
  };
  function value(node) {
    if (ts.isStringLiteral(node)) return node.text;
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(value);
    return invalid();
  }
  for (const statement of source.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const) ||
      !statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    )
      continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || name.text !== 'profile' || !initializer) continue;
      const object = ts.isSatisfiesExpression(initializer) ? initializer.expression : initializer;
      if (!ts.isObjectLiteralExpression(object)) return invalid();
      return Object.fromEntries(
        object.properties.map((prop) => {
          if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return invalid();
          return [prop.name.text, value(prop.initializer)];
        }),
      );
    }
  }
  return invalid();
}

export async function buildRoamExtension(root) {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const { name, version, description, license } = manifest;
  if (!manifest.chord?.plugins.includes('dist/roam')) return;
  const id = basename(name);
  const dir = join(root, 'dist/roam');
  await mkdir(dir, { recursive: true });
  for (const name of await readdir(dir)) {
    if (name.endsWith('-policy.ts') || name === 'roam-profile.ts') await rm(join(dir, name));
  }
  const write = (file, value) =>
    writeFile(
      join(dir, file),
      typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n',
    );
  const sdk = resolve(root, 'node_modules/@earendil-works/pi-coding-agent/dist/core');
  const entry = resolve(root, 'src/roam.ts');
  const profile = readProfile(entry, await readFile(entry, 'utf8'));
  const { commandPolicies, producers } = manifest.roamDependencies ?? {};
  if (commandPolicies) profile.commandPolicies = commandPolicies;
  if (producers) profile.producers = producers;
  const external = profile.external ?? [];
  // Only authorization and write tracking need command mappings.
  const policies = profile.commandPolicies ?? [];
  const imports = [];
  for (const [index, pkg] of policies.entries()) {
    if (!/^pi-[a-z0-9-]+$/.test(pkg)) throw Error('Invalid command policy package');
    await cp(resolve(root, '..', pkg, 'src/command-policy.ts'), join(dir, pkg + '-policy.ts'));
    imports.push(`import * as p${index} from './${pkg}-policy.ts';`);
  }
  await write('policies.ts', [
    ...imports,
    await read('../../src/command-policy.ts'),
    `export const commandOperation = commandPolicy([${policies.map((_, i) => 'p' + i).join(', ')}]);`,
  ].join('\n'));
  // The retained browser has its own lifecycle, independent of the Roam worker.
  let browser;
  if (profile.sessionWorker) {
    browser = await build({
      entryPoints: [resolve(root, 'src/session-worker.ts')],
      write: false,
      platform: 'node',
      target: 'node24',
      format: 'esm',
      bundle: true,
      minify: true,
      banner: {
        js: "import {createRequire as makeRequire} from 'node:module'; const require=makeRequire(import.meta.url);",
      },
      alias: { '@earendil-works/pi-coding-agent': join(sdk, 'tools/truncate.js') },
    });
  }
  const feature = await build({
    stdin: {
      contents:
        "export {resolveHome} from '@amaster.ai/pi-shared/settings';\n" +
        "export {withAgentToolErrors} from '@amaster.ai/pi-shared';\n" +
        (profile.skills
          ? `import { registerFeature as register } from './src/roam.ts';
             import { resolve } from 'node:path';
             export function registerFeature(host) { register(host, resolve(featureDir, '../../skills')); }`
          : "export { registerFeature } from './src/roam.ts';"),
      resolveDir: resolve(root),
    },
    write: false,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    bundle: true,
    minify: true,
    supported: { 'dynamic-import': false },
    define: { 'import.meta.url': 'featureURL', __dirname: 'featureDir' },
    banner: {
      js: `import {createRequire as makeRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {dirname} from 'node:path';
const featureURL=import.meta.url;
const featureDir=dirname(fileURLToPath(featureURL));
const require=makeRequire(featureURL);`,
    },
    external,
    plugins: [
      {
        name: 'native-roam',
        setup(builder) {
          // Roam always supplies Models. Do not bundle CLI fallback transports and provider SDKs.
          builder.onResolve({ filter: /^\.\/model-compat\.js$/ }, () => ({
            path: 'registry-only',
            namespace: 'models',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'models' }, () => ({
            contents: 'export const dispatch = undefined;',
          }));
          builder.onResolve({ filter: /^@earendil-works\/pi-coding-agent$/ }, () => ({
            path: 'helpers',
            namespace: 'roam',
            sideEffects: false,
          }));
          builder.onLoad({ filter: /.*/, namespace: 'roam' }, () => ({
            resolveDir: resolve(root),
            contents: `
            export * from ${JSON.stringify(join(sdk, 'tools/truncate.js'))};
            ${profile.sessionFiles ? `export {migrateSessionEntries,parseSessionEntries} from ${JSON.stringify(join(sdk, 'session-manager.js'))};` : ''}
            export {convertToLlm} from ${JSON.stringify(join(sdk, 'messages.js'))};
            export {resolveConfigDir as getAgentDir} from '@amaster.ai/pi-shared/settings';
            export const VERSION = '1.12.0';
          `,
          }));
        },
      },
    ],
  });
  await Promise.all([
    write('README.md', '# ' + id + '\n\n' + description + '\n'),
    write('tsconfig.json', {
      extends: '@earendil-works/pi-roam/tsconfig.plugin.json',
      include: ['*.ts'],
    }),
    write(
      'plugin.ts',
      (await read('plugin.ts')).replace('plugin(id)', 'plugin(' + JSON.stringify(id) + ')'),
    ),
    profile.approval || profile.authorize
      ? cp(source('request-form.ts'), join(dir, 'web.ts'))
      : rm(join(dir, 'web.ts'), { force: true }),
    write('plugin.json', { name: id, version, title: id, description }),
    write('package.json', {
      name: name + '-roam',
      version,
      private: true,
      type: 'module',
      keywords: ['pi-roam-plugin'],
      license,
      description,
      devDependencies: { '@earendil-works/pi-roam': '1.12.0' },
      peerDependencies: { '@earendil-works/pi-roam': '^1.12.0' },
    }),
    cp(source('../../src/model-parameters.ts'), join(dir, 'model-parameters.ts')),
    cp(source('../../src/agent-error.ts'), join(dir, 'agent-error.ts')),
    cp(source('../../src/feature.ts'), join(dir, 'contracts.ts')),
    rm(join(dir, 'feature.d.ts'), { force: true }),
    write(
      'identity.ts',
      `import type {RoamProfile} from './contracts.ts';
export const id:string = ${JSON.stringify(id)};
export const profile:RoamProfile = ${JSON.stringify(profile)};
// The 20 MiB vision budget needs room for Base64, text and JSON metadata.
export const frameLimit = ${profile.images ? 32 : 12} * 1024 * 1024;
`,
    ),
    ...[
      'persistence.ts',
      'approval.ts',
      'listeners.ts',
      'failure.ts',
      'pool.ts',
      'discovery.ts',
      'hooks.ts',
      'capacity.ts',
      'history.ts',
      'catalog.ts',
      'machine.ts',
      'server.ts',
      'worker.ts',
      'session.ts',
    ].map((file) => cp(source(file), join(dir, file))),
  ]);
  const runtime = await build({
    stdin: { contents: await read('target.mjs'), resolveDir: resolve(dir) },
    tsconfigRaw: {},
    platform: 'node',
    target: 'node24',
    format: 'esm',
    bundle: true,
    write: false,
    minify: true,
    external: ['./feature.js'],
    alias: {
      '@earendil-works/pi-ai/validation': resolve(
        root,
        '../shared/node_modules/@earendil-works/pi-ai/dist/utils/validation.js',
      ),
      '@earendil-works/pi-ai/event-stream': resolve(
        root,
        '../shared/node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js',
      ),
    },
  });
  const files = {
    version,
    'runtime.js': runtime.outputFiles[0].text,
    'feature.js': feature.outputFiles[0].text,
  };
  if (profile.skills && existsSync(join(root, 'skills'))) {
    const skills = join(root, 'skills');
    files.skills = [];
    for (const entry of await readdir(skills, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      const parts = relative(skills, path).split(sep);
      files.skills.push([parts, (await readFile(path)).toString('base64')]);
    }
  }
  if (browser) files['session-worker.js'] = browser.outputFiles[0].text;
  for (const file of ['session-worker.js', 'feature.js'])
    await rm(join(dir, file), { force: true });
  const sourceCode = gzipSync(JSON.stringify(files)).toString('base64');
  if (sourceCode.length > 11 * 1024 * 1024)
    throw Error('Roam bundle exceeds the Work request budget');
  await write(
    'program.ts',
    'export const bootstrap=' +
      JSON.stringify(await read('bootstrap.mjs')) +
      ';\nexport const source=' +
      JSON.stringify(sourceCode) +
      ';\n',
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildRoamExtension(process.cwd());
