import { buildWorker } from '../../shared/roam/build.mjs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('.', import.meta.url)));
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
  'worker.ts',
])
  await cp('host/' + name, 'dist/' + name);
for (const name of ['plugin.json', 'package.json']) {
  const manifest = JSON.parse(await read('host/' + name));
  await writeFile('dist/' + name, JSON.stringify({ ...manifest, version }, null, 2) + '\n');
}
const css = await read('src/style.css'),
  script = await read('src/editor.js');
const page = (await read('src/editor.html'))
  .replace('/* styles */', () => css)
  .replace('/* script */', () => script);
await writeFile('dist/editor.html', page);
await buildWorker(process.cwd());
