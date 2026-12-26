// After building the editor, run node tests/refresh.mjs [absolute playwright-core directory].
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
const { chromium } = createRequire(import.meta.url)(process.argv[2] ?? 'playwright-core');
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const body = await readFile(new URL('../dist/editor.html', import.meta.url), 'utf8');
  await page.route('http://localhost/', (route) => route.fulfill({ contentType: 'text/html', body }));
  await page.addInitScript(() => {
    let listings = 0;
    window.loads = [];
    window.names = ['one.jpg'];
    const interval = window.setInterval;
    window.setInterval = (fn, ms) => {
      if (ms !== 8000) return interval(fn, ms);
      window.poll = fn;
      return 1;
    };
    addEventListener('message', ({ data, ports }) => {
      const send = (data) => ports[0].postMessage({ data });
      if (data.action === 'load') {
        const width = data.item.name.includes('huge') ? 5000 : 10;
        const image = data.item.name.includes('bad') ? '' :
          `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width}"/>`;
        const done = () => send(new Blob([image], { type: 'image/svg+xml' }));
        window.loads.push(data.item.name);
        if (window.hold) {
          window.hold = false;
          window.resume = done;
        } else if (window.loads.length === 2 && !window.finishLoad) window.finishLoad = done;
        else done();
      } else if (data.action === 'list') {
        if (window.advance) {
          const now = performance.now.bind(performance);
          performance.now = () => now() + 32000;
          window.advance = false;
        }
        if (++listings === 3) window.finishRefresh = () => send({ items: [] });
        else send({ items: window.names.map(name => ({ name, modified: 1, size: 1 })) });
      } else if (data.action === 'import') {
        window.names.push('import.png');
        send('import.png');
      } else if (data.action === 'new') {
        send({ stem: 'studio-batch', text: '' });
      }
    });
  });
  await page.goto('http://localhost/');
  const photo = page.locator('.card .photo');
  await photo.waitFor();
  // Finish dragging while a replacement image is still decoding.
  await page.click('#refresh');
  await page.waitForFunction(() => !!window.finishLoad);
  const box = await photo.boundingBox();
  await photo.hover();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2);
  await page.mouse.up();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('pi-image:')).positions['one.jpg'][0]);
  const old = await photo.elementHandle();
  await page.evaluate(() => window.finishLoad());
  await old.waitForElementState('hidden');
  assert.ok(Math.abs(await photo.evaluate(el => parseFloat(el.parentElement.style.left)) - saved) < 0.01);

  await page.click('#refresh');
  await page.waitForFunction(() => !!window.finishRefresh);
  await photo.hover();
  await page.mouse.down();
  await page.evaluate(() => window.finishRefresh());
  await photo.waitFor({ state: 'detached' });
  await page.mouse.move(400, 350);
  await page.mouse.up();
  await page.click('#theme');
  await page.click('#new');
  await page.waitForFunction(() => !!window.poll);
  for (const i of [1, 2]) {
    await page.evaluate(async i => {
      window.names.push(`studio-batch-${i}.jpg`);
      await window.poll();
    }, i);
    assert.equal(await photo.count(), i + 1);
    const first = await photo.first().elementHandle();
    await page.evaluate(() => window.poll());
    assert.ok(await first.evaluate(el => el.isConnected), 'unchanged listing should not redraw');
  }
  await page.evaluate(() => { window.loads = []; });
  await page.setInputFiles('#file', { name: 'import.png', mimeType: 'image/png', buffer: Buffer.from('test') });
  await page.locator('.card.sel', { hasText: 'import.png' }).waitFor({ timeout: 2500 });
  assert.deepEqual(await page.evaluate(() => window.loads), ['import.png']);
  await page.evaluate(async () => {
    window.loads = [];
    window.names.push('studio-batch-bad.jpg', 'studio-batch-huge.jpg');
    await window.poll();
    await window.poll();
    window.names.push('studio-batch-3.jpg');
    await window.poll();
  });
  assert.equal(await photo.count(), 5);
  assert.deepEqual(await page.evaluate(() => window.loads.sort()), [
    'studio-batch-3.jpg', 'studio-batch-bad.jpg', 'studio-batch-huge.jpg',
  ]);
  await page.evaluate(async () => {
    window.loads = [];
    window.names.push('studio-batch-4.jpg');
    window.advance = true;
    await window.poll();
  });
  assert.deepEqual(await page.evaluate(() => window.loads), []);
  assert.equal(await photo.count(), 5);
  await page.evaluate(() => {
    window.hold = true;
    window.pendingRefresh = window.poll();
  });
  await page.waitForFunction(() => !!window.resume);
  await photo.first().click();
  await page.evaluate(() => {
    window.resume();
    return window.pendingRefresh;
  });
  assert.equal(await photo.count(), 6);
  assert.match(await page.locator('.card.sel').innerText(), /one.jpg/);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
