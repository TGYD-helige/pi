// Run against the built editor with the video workbench's Playwright installation.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
const require = createRequire(new URL('../../../pi-video-gen/roam/package.json', import.meta.url));
const { chromium } = require('playwright-core');
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const body = await readFile(new URL('../dist/editor.html', import.meta.url), 'utf8');
  await page.route('http://localhost/', (route) => route.fulfill({ contentType: 'text/html', body }));
  await page.addInitScript(() => {
    let initial = true;
    addEventListener('message', ({ data, ports }) => {
      const send = (data) => ports[0].postMessage({ data });
      if (data.action === 'load') {
        const image = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
        send(new Blob([image], { type: 'image/svg+xml' }));
      } else if (data.action === 'list') {
        if (initial) send({ items: [{ name: 'one.jpg' }] });
        else window.finishRefresh = () => send({ items: [] });
        initial = false;
      }
    });
  });
  await page.goto('http://localhost/');
  const photo = page.locator('.card .photo');
  await photo.waitFor();
  await page.click('#refresh');
  await page.waitForFunction(() => !!window.finishRefresh);
  await photo.hover();
  await page.mouse.down();
  await page.evaluate(() => window.finishRefresh());
  await photo.waitFor({ state: 'detached' });
  await page.mouse.move(400, 350);
  await page.mouse.up();
  await page.click('#theme');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
