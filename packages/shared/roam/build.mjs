import { build } from 'esbuild';
import { cp, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// Ship a self-contained Node program so a remote session does not import dependencies from its project.
export async function buildWorker(root, options = {}) {
  const {
    outputFiles: [bundle],
  } = await build({
    ...options,
    // Bundle only the pure truncation helper used by the generation modules.
    alias: {
      '@earendil-works/pi-coding-agent': resolve(
        root,
        '../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/truncate.js',
      ),
    },
    entryPoints: [resolve(root, 'runner.ts')],
    platform: 'node',
    target: 'node22',
    format: 'esm',
    bundle: true,
    write: false,
    minifyWhitespace: true,
    minifySyntax: true,
  });
  await cp(resolve(root, '../src/media-tools.ts'), resolve(root, 'dist/media-tools.ts'));
  await cp(new URL('./machine.ts', import.meta.url), resolve(root, 'dist/machine.ts'));
  const bootstrap = await readFile(new URL('./bootstrap.mjs', import.meta.url), 'utf8');
  await writeFile(
    resolve(root, 'dist/program.ts'),
    'export const bootstrap = ' +
      JSON.stringify(bootstrap) +
      ';\nexport const program = ' +
      JSON.stringify(bundle.text) +
      ';\n',
  );
}
