// Run from roam: node tests/preview.ts (or --source for an in-memory build).
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { build } from 'vite';

async function editor() {
  if (!process.argv.includes('--source')) return readFile('dist/editor.html');
  const result = await build({ build: { write: false }, logLevel: 'error' });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert('output' in bundle);
  const file = bundle.output.find((item) => item.fileName === 'editor.html');
  assert(file?.type === 'asset');
  return Buffer.from(file.source);
}
const body = await editor();
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  page.setDefaultTimeout(4000);
  const url = 'http://localhost/editor';
  await page.route('**/*', (route) =>
    route.request().url() === url
      ? route.fulfill({ contentType: 'text/html', body })
      : route.abort(),
  );
  await page.goto(url + '#workspace&locale=en-US');
  await page.locator('.tile').first().waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  await page.getByText('2 tracks on').waitFor();
  await page.getByTitle('Mute Music').click();
  await page.getByText('1 track on').waitFor();
  await page.getByLabel('Creative brief').fill('保留 this brief');
  await page.getByRole('button', { name: 'Save locally' }).click();
  await page.getByText('Saved locally').waitFor();
  await page.getByRole('button', { name: 'Storyboard', exact: true }).click();
  await page.getByLabel('Shot name').waitFor();
  await page.goto(url + '#workspace&locale=zh-Hans');
  await page.reload();
  assert.equal(await page.getByLabel('创意简报').inputValue(), '保留 this brief');
  await page.goto(url);
  await page.reload();
  const click = (name: string) => page.getByRole('button', { name, exact: true }).first().click();
  await page.getByLabel('片头文字').fill('');
  await click('分镜');
  const shots = page.locator('.line');
  async function take(index: number, color: string) {
    await shots.nth(index).locator('b').first().click();
    const png = await page.evaluate((color) => {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL();
    }, color);
    const count = await page.locator('.takes button').count();
    await page.getByLabel('导入候选版本').setInputFiles({
      name: 'marker.png',
      mimeType: 'image/png',
      buffer: Buffer.from(png.split(',')[1], 'base64'),
    });
    await page.locator('.takes button').nth(count).waitFor();
  }
  await take(0, 'red');
  await take(2, 'blue');
  await take(1, 'lime');
  await take(1, 'yellow');
  await page.locator('.takes button').nth(-2).click();
  const sources = () =>
    shots.locator('img').evaluateAll((images) =>
      Promise.all(
        images.map(async (image) => {
          if (!(image instanceof HTMLImageElement)) throw Error('Missing shot image');
          const response = await fetch(image.src);
          return [...new Uint8Array(await response.arrayBuffer())];
        }),
      ),
    );
  const before = await sources();
  await page.locator('.takes button').last().click();
  const after = await sources();
  assert.equal(after.length, 3);
  assert.notDeepEqual(after[1], before[1]);
  assert.deepEqual(after, [before[0], after[1], before[2]]);
  await click('保存到本机');
  await page.getByText('已保存到本机').waitFor();
  await page.reload();
  await click('分镜');
  assert.deepEqual(await sources(), after);
  await click('审片');
  const hyper = page.locator('hyperframes-player');
  const stage = page.locator('.stage > div');
  async function marker(expected: number[]) {
    const deadline = Date.now() + 4000;
    let pixel: number[];
    do {
      const data = await stage.screenshot();
      pixel = await page.evaluate(async (png) => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + png;
        await image.decode();
        const ctx = document.createElement('canvas').getContext('2d')!;
        ctx.drawImage(image, 0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
      }, data.toString('base64'));
      if (pixel.every((value, i) => Math.abs(value - expected[i]) < 5)) return;
    } while (Date.now() < deadline);
    assert.deepEqual(pixel, expected);
  }
  for (const engine of ['HyperFrames', 'Remotion']) {
    await page.getByLabel('预览引擎').selectOption(engine);
    await (engine === 'HyperFrames' ? hyper : stage.locator('img.roam-media').first()).waitFor();
    for (const [index, color] of [
      [255, 0, 0],
      [255, 255, 0],
      [0, 0, 255],
    ].entries()) {
      await page.locator('.track button').nth(index).click();
      await marker(color);
      assert.equal(await stage.getByRole('alert').count(), 0);
    }
  }
  await page.getByLabel('预览引擎').selectOption('HyperFrames');
  await click('上一镜');
  await marker([255, 255, 0]);
  await click('播放');
  await hyper.dispatchEvent('error');
  await page.getByRole('alert').filter({ hasText: '原始素材' }).waitFor();
  assert.ok(await page.getByRole('button', { name: '播放', exact: true }).isDisabled());
  await page.keyboard.press('Space');
  await page.getByRole('button', { name: '播放', exact: true }).waitFor();
  await marker([255, 255, 0]);
  await click('下一镜');
  await marker([0, 0, 255]);
  await click('重试');
  await hyper.waitFor();
  await marker([0, 0, 255]);
  await page.getByLabel('预览引擎').selectOption('Remotion');
  await page.clock.install();
  // Simulate a player that never acknowledges initialization.
  await page.evaluate(() =>
    document.addEventListener(
      'ready',
      (event) => {
        if (event.target instanceof Element && event.target.matches('hyperframes-player'))
          event.stopImmediatePropagation();
      },
      true,
    ),
  );
  await page.getByLabel('预览引擎').selectOption('HyperFrames');
  await hyper.waitFor();
  await page.clock.fastForward(11000);
  await page.getByRole('alert').filter({ hasText: '初始化超时' }).waitFor();
  await page.getByLabel('预览引擎').selectOption('Remotion');
  await stage.locator('img.roam-media').first().waitFor();
  await marker([0, 0, 255]);
  await page.clock.fastForward(11000);
  await stage.locator('img.roam-media').first().dispatchEvent('error');
  await page.getByRole('alert').filter({ hasText: 'Remotion 加载失败' }).waitFor();
  await marker([0, 0, 255]);
} finally {
  await browser.close();
}
