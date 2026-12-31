import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { buildWorker } from '../../shared/roam/build.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
process.chdir(root);
const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json'], { stdio: 'inherit' });

const read = (path) => readFile(path, 'utf8');
const { version } = JSON.parse(await read('../package.json'));
await mkdir('dist', { recursive: true });
await cp('host/tsconfig.plugin.json', 'dist/tsconfig.json');
for (const name of [
  'README.md',
  'contract.web.ts',
  'plugin.ts',
  'server.ts',
  'web.tsx',
  'images.ts',
  'messages.ts',
  'worker.ts',
])
  await cp('host/' + name, 'dist/' + name);
await cp('host/locales', 'dist/locales', { recursive: true });
for (const name of ['plugin.json', 'package.json']) {
  const manifest = JSON.parse(await read('host/' + name));
  await writeFile('dist/' + name, JSON.stringify({ ...manifest, version }, null, 2) + '\n');
}
const { outputFiles: [script] } = await build({
  absWorkingDir: root,
  entryPoints: ['src/editor.ts'],
  bundle: true,
  format: 'iife',
  target: 'es2022',
  write: false,
});
const css = await read('src/style.css');
const page = (await read('src/editor.html'))
  .replace('/* styles */', () => css)
  .replace('/* script */', () => script.text.replace(/<\/script/gi, '<\\/script'));
await writeFile('dist/editor.html', page);
await buildWorker(root);
