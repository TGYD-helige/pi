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
  async function holdPoll(name) {
    await page.evaluate(name => {
      window.resume = undefined;
      window.hold = true;
      if (name) window.names.unshift(name);
      window.pendingRefresh = window.poll();
    }, name);
    await page.waitForFunction(() => !!window.resume);
  }
  const finishPoll = () => page.evaluate(() => {
    window.resume();
    return window.pendingRefresh;
  });
  await holdPoll();
  await photo.first().click();
  await finishPoll();
  assert.equal(await photo.count(), 6);
  assert.match(await page.locator('.card.sel').innerText(), /one.jpg/);
  // Start writing after the poll has started, with the caret inside the brief.
  await holdPoll('studio-batch-5.jpg');
  const brief = page.locator('.brief');
  const transform = () => page.locator('#world').evaluate(el => el.style.transform);
  await page.click('#in');
  await brief.fill('夕照');
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  const before = await transform();
  await finishPoll();
  assert.equal(await photo.count(), 7);
  await page.keyboard.insertText('阳');
  assert.equal(await brief.inputValue(), '夕阳照');
  assert.equal(await transform(), before);
  // Keep dragging the same image even when a new file changes its index.
  await page.click('#fit');
  await holdPoll('studio-batch-6.jpg');
  const target = page.locator('.card', { hasText: 'one.jpg' }).locator('.photo');
  const start = await target.boundingBox();
  const midX = start.x + start.width / 2, midY = start.y + start.height / 2;
  await page.mouse.move(midX, midY);
  await page.mouse.down();
  await page.mouse.move(midX + 30, midY);
  // A second touch cannot move, end or take over the pointer's captured drag.
  const duringDrag = await target.boundingBox();
  await page.locator('#view').evaluate(view => {
    for (const type of ['pointermove', 'lostpointercapture', 'pointerdown']) {
      view.dispatchEvent(new PointerEvent(type, { pointerId: 77, pointerType: 'touch', clientX: 10, clientY: 10 }));
    }
  });
  assert.deepEqual(await target.boundingBox(), duringDrag);
  await finishPoll();
  assert.equal(await photo.count(), 8);
  await page.mouse.move(midX + 70, midY);
  await page.mouse.up();
  assert.ok(Math.abs((await target.boundingBox()).x - start.x - 70) < 1);
  assert.match(await page.locator('.card.sel').innerText(), /one.jpg/);
  // Pasting a long brief must never show more text than the editor retains.
  await brief.fill('画面'.repeat(600));
  const accepted = await brief.inputValue();
  await page.click('#toggle');
  await page.click('#expand');
  assert.equal(await brief.inputValue(), accepted);
  assert.equal(accepted, '画面'.repeat(500));
  assert.match(await page.locator('.tag').first().innerText(), /1000/);
  const canvasBeforeScroll = await transform();
  await brief.evaluate(el => { el.scrollTop = 0; });
  await brief.hover();
  await page.mouse.wheel(0, 100);
  await page.waitForFunction(() => document.querySelector('.brief').scrollTop > 0, null, { timeout: 1500 });
  assert.equal(await transform(), canvasBeforeScroll);
  await page.reload();
  await photo.first().waitFor();
  assert.equal(await brief.inputValue(), accepted);
  await page.goto('http://localhost/#&locale=fr-FR');
  await page.reload();
  await photo.first().waitFor();
  assert.equal(await page.locator('#import').innerText(), '＋ Import');
  assert.equal(await page.getByLabel('Creative brief').inputValue(), accepted);
  assert.equal(await page.locator('[data-action="video"]').innerText(), '▷ Use as first frame');
  assert.equal(await page.locator('#count').innerText(), '1 image');
  await page.goto('http://localhost/#&locale=zh-CN&pane');
  await page.reload();
  await page.locator('#expand').waitFor({state: 'attached'});
  assert.equal(await page.locator('#toggle').textContent(), '展开工作台');
  assert.equal(await page.locator('#import').innerText(), '＋ 导入');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
