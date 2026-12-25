import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
export default defineConfig({
  publicDir: 'host',
  server: { fs: { allow: [process.cwd()] } },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    lib: { entry: 'src/main.tsx', formats: ['iife'], name: 'VideoStudio' },
    cssCodeSplit: false,
    target: 'es2022',
  },
  plugins: [
    {
      name: 'roam-document',
      apply: 'build',
      enforce: 'post',
      generateBundle(_, bundle) {
        let js = '',
          css = '';
        for (const file of Object.values(bundle)) {
          if (file.type === 'chunk') js = file.code;
          else if (file.fileName.endsWith('.css')) css = String(file.source);
          else throw new Error(`Unexpected external asset: ${file.fileName}`);
          delete bundle[file.fileName];
        }
        if (!js || !css) throw new Error('Incomplete editor bundle');
        const source = readFileSync('index.html', 'utf8').replace(
          '<script type="module" src="/src/main.tsx"></script>',
          () => `<style>${css}</style><script>${js.replace(/<\/script/gi, '<\\/script')}</script>`,
        );
        this.emitFile({ type: 'asset', fileName: 'editor.html', source });
      },
    },
  ],
});
