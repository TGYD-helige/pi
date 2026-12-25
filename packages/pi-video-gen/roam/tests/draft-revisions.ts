// Exercise independent editor connections against a real, isolated IndexedDB.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const bundle = await build({
  configFile: false,
  publicDir: false,
  logLevel: 'error',
  build: { write: false, lib: { entry: 'src/project.ts', formats: ['iife'], name: 'studio' } },
});
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage();
  await page.route('http://localhost/editor', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<html></html>' }),
  );
  await page.goto('http://localhost/editor#revisions');
  await page.addScriptTag({ content: bundle[0].output[0].code });
  const result = await page.evaluate(async () => {
    const { load } = (window as typeof window & { studio: typeof import('../src/project.ts') })
      .studio;
    const board = {
      title: 'first',
      brief: '',
      engine: 'HyperFrames' as const,
      shots: [],
      positions: {},
    };
    const workspace = await load();
    await Promise.all([workspace.save(board), workspace.save({ ...board, title: 'second' })]);
    const saved = await load();
    const open = () => load('demo', 'scope', async () => []);
    const a = await open(),
      b = await open();
    await b.save(board);
    const remove = await workspace.drafts.prepareDelete(b.job);
    await remove();
    const keys = await workspace.drafts.draftKeys();
    const snapshot = await a.snapshotCheck()();
    const stale = await a.save(board).then(
      () => true,
      () => false,
    );
    const fresh = await open();
    await fresh.save({ ...board, title: 'fresh' });
    const restored = await open();
    return {
      snapshot,
      stale,
      keys,
      revision: saved.project?.revision,
      title: saved.project?.title,
      restored: restored.project?.title,
      old: await b.snapshotCheck()(),
    };
  });
  assert.deepEqual(result, {
    snapshot: 'external',
    stale: false,
    keys: [],
    revision: 2,
    title: 'second',
    restored: 'fresh',
    old: 'external',
  });
} finally {
  await browser.close();
}
