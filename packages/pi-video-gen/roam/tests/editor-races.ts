// Browser-only regression tests: never open a user's Roam profile or use live media.
import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
import { chromium, type Page } from 'playwright-core';

const b = await chromium.launch({ channel: 'chrome' });
const origin = 'http://127.0.0.1:58888';
async function editor(p: Page, pane = false) {
  p.setDefaultTimeout(5000);
  await p.route(origin + '/editor', (r) =>
    r.fulfill({ path: resolve('dist/editor.html'), contentType: 'text/html' }),
  );
  await p.goto(origin + '/editor#qa' + (pane ? '&pane' : ''));
  await p.getByLabel('保存到本机').waitFor();
}
async function importing() {
  const context = await b.newContext();
  const page = await context.newPage();
  await editor(page);
  await page.getByLabel('分镜', { exact: true }).click();
  await page.evaluate(() => {
    const decode = Image.prototype.decode;
    Image.prototype.decode = async function () {
      await decode.call(this);
      await new Promise<void>((ok) => {
        window.addEventListener('decoded', () => ok(), { once: true });
        document.body.dataset.decoding = 'yes';
      });
    };
  });
  await page.locator('aside input[type=file]').setInputFiles('assets/0.jpg');
  await page.locator('[data-decoding=yes]').waitFor();
  await page.getByLabel('镜头名称').fill('导入时修改');
  const blocked = await page.getByLabel('保存到本机').isDisabled();
  const locked = await page.locator('.takes button').first().isDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event('decoded')));
  await page.locator('.takes button').nth(3).waitFor();
  await page.getByLabel('保存到本机').click();
  await page.getByText('已保存到本机').waitFor();
  const stale = await page.context().newPage();
  await editor(stale);
  await page.reload();
  await page.getByLabel('分镜', { exact: true }).click();
  assert.ok(
    await page
      .locator('.still')
      .evaluate((e) => e instanceof HTMLImageElement && e.src.startsWith('blob:')),
    'lost imported picture',
  );
  assert.ok(blocked, 'saving must wait for decode');
  assert.ok(locked, 'late imports must not override manual picks');
  await page.getByLabel('片头文字').fill('Latest');
  await page.getByLabel('保存到本机').click();
  await page.getByText('已保存到本机').waitFor();
  await stale.getByLabel('保存到本机').click();
  await stale.getByText(/其他窗口已保存/).waitFor();
  await stale.getByRole('status').click();
  let downloaded = false;
  stale.on('download', () => (downloaded = true));
  await stale.getByLabel('审片', { exact: true }).click();
  await stale.getByLabel('下载合成包').click();
  await stale.getByText(/其他窗口已保存/).waitFor();
  await stale.waitForTimeout(150);
  assert.equal(downloaded, false, 'a stale preview must not export an old draft');
  await stale.reload();
  assert.equal(await stale.getByLabel('片头文字').inputValue(), 'Latest');
  await page.context().close();
}
async function boundary() {
  const p = await b.newPage();
  await editor(p, true);
  const clip = p.locator('.audioClip').first();
  await clip.waitFor();
  await clip.evaluate((el) => {
    const box = el.parentElement!.getBoundingClientRect();
    el.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        detail: 1,
        clientX: Math.ceil(box.left + box.width / 3) - 1,
      }),
    );
  });
  await p.locator('.frameCount').filter({ hasText: 'F121 ' }).waitFor({ state: 'attached' });
  assert.match(
    await p.locator('.activeShot').innerText(),
    /^02/,
    'frame 121 must belong to shot 2',
  );
  await p.close();
}
async function staleDownload(expire = false) {
  const p = await b.newPage();
  await editor(p);
  await p.getByLabel('审片', { exact: true }).click();
  await p.locator('.audioClip').nth(1).waitFor();
  await p.evaluate(() => {
    const render = OfflineAudioContext.prototype.startRendering;
    OfflineAudioContext.prototype.startRendering = async function () {
      const buffer = await render.call(this);
      await new Promise<void>((ok) => {
        window.addEventListener('release', () => ok(), { once: true });
        document.body.dataset.rendering = 'yes';
      });
      requestAnimationFrame(() =>
        requestAnimationFrame(() => (document.body.dataset.done = 'yes')),
      );
      return buffer;
    };
    HTMLAnchorElement.prototype.click = () => {
      document.body.dataset.download = 'yes';
    };
  });
  if (expire) await p.clock.install();
  await p.getByLabel('下载合成包').click();
  await p.locator('[data-rendering=yes]').waitFor();
  if (expire) {
    await p.clock.fastForward(61000);
    await p.getByText(/导出超时/).waitFor({ timeout: 1200 });
  }
  await p.getByLabel('分镜', { exact: true }).click();
  await p.getByLabel('审片', { exact: true }).click();
  const blocked = await p.getByLabel('下载合成包').isDisabled();
  await p.evaluate(() => window.dispatchEvent(new Event('release')));
  await p.locator('[data-done=yes]').waitFor();
  assert.equal(await p.locator('[data-download]').count(), 0, 'cancelled export downloaded');
  assert.ok(blocked, 'second export raced first');
  await p.close();
}
async function layout() {
  const p = await b.newPage();
  await editor(p);
  const middle = p.locator('.react-flow__node').filter({ hasText: '穿过浪壁' });
  const pos = () => middle.evaluate((e) => (e instanceof HTMLElement ? e.style.transform : ''));
  const before = await pos();
  assert.ok(before);
  await p.getByLabel('分镜', { exact: true }).click();
  await p.getByLabel('上移').nth(1).click();
  await p.getByLabel('画布', { exact: true }).click();
  assert.equal(await pos(), before, 'moving a shot must not swap its layout');
  await p.close();
}
async function offset() {
  const p = await b.newPage();
  await editor(p);
  await p.getByLabel('审片', { exact: true }).click();
  await p.getByLabel('导入旁白').setInputFiles('assets/shore.wav');
  await p.getByText('对齐播放头').waitFor();
  await p.locator('.playhead').press('End');
  await p.getByText('对齐播放头').click();
  const left = await p
    .locator('.lane')
    .last()
    .locator('.audioClip')
    .evaluate((el) => parseFloat((el as HTMLElement).style.left));
  assert.ok(Math.abs(left - (100 * 359) / 360) < 0.001, `last frame offset ${left}%`);
  await p.close();
}
async function muted(expire = false) {
  const p = await b.newPage();
  await editor(p);
  await p.getByLabel('审片', { exact: true }).click();
  await p.locator('.audioClip').nth(1).waitFor();
  if (expire) await p.clock.install();
  await p.evaluate(() => {
    const orig = AudioContext.prototype.decodeAudioData;
    AudioContext.prototype.decodeAudioData = async function (data) {
      const decoded = await orig.call(this, data);
      await new Promise<void>((resolve) => {
        window.addEventListener('decoded', () => resolve(), { once: true });
        document.body.dataset.decoding = 'yes';
      });
      return decoded;
    };
  });
  await p.getByLabel('导入配乐').setInputFiles('assets/shore.wav');
  await p.locator('[data-decoding=yes]').waitFor();
  if (expire) {
    await p.clock.fastForward(31000);
    await p.getByText(/音频读取超时/).waitFor({ timeout: 1500 });
    assert.ok(await p.getByLabel('保存到本机').isEnabled());
    await p.evaluate(() => window.dispatchEvent(new Event('decoded')));
    await p.getByLabel('保存到本机').click();
    await p.getByText('已保存到本机').waitFor();
    assert.equal(await p.getByText('对齐播放头').count(), 0);
    await p.close();
    return;
  }
  await p.getByTitle('静音配乐', { exact: true }).click();
  await p.evaluate(() => window.dispatchEvent(new Event('decoded')));
  await p.getByText('对齐播放头').waitFor();
  assert.equal(
    await p.getByTitle('取消静音配乐').count(),
    1,
    'late replacement must preserve mute',
  );
  await p.close();
}
async function startAudio() {
  const p = await b.newPage();
  await editor(p, true);
  await p.locator('.audioClip').nth(1).waitFor();
  await p.evaluate(() => {
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when, offset, duration) {
      document.body.dataset.startOffset ??= String(offset ?? 0);
      start.call(this, when, offset, duration);
    };
  });
  await p.getByLabel('播放', { exact: true }).click();
  await p.locator('[data-start-offset]').waitFor();
  assert.equal(await p.locator('body').getAttribute('data-start-offset'), '0');
  await p.close();
}
async function lastPause() {
  const p = await b.newPage();
  await editor(p, true);
  await p.locator('.audioClip').nth(1).waitFor();
  await p.getByLabel('播放', { exact: true }).click();
  await p.waitForFunction(
    () => Number(document.querySelector<HTMLInputElement>('.playhead')?.value) > 0.2,
  );
  await p.evaluate(async () => {
    const el = document.querySelector('hyperframes-player')!;
    Object.defineProperty(el, 'currentTime', {
      value: 359 / 30,
      configurable: true,
    });
    el.dispatchEvent(new Event('timeupdate'));
    await new Promise(requestAnimationFrame);
    document.querySelector<HTMLButtonElement>('.playToggle')!.click();
  });
  await p.getByLabel('播放', { exact: true }).waitFor();
  assert.match((await p.locator('.frameCount').textContent()) ?? '', /F360/);
  await p.close();
}
async function fallback() {
  const p = await b.newPage();
  await editor(p, true);
  await p.locator('hyperframes-player').waitFor();
  await p.locator('hyperframes-player').dispatchEvent('error');
  await p.getByRole('alert').waitFor();
  assert.ok(await p.getByLabel('引用到对话').isDisabled(), 'must not quote an unrendered frame');
  await p.getByRole('button', { name: 'Remotion', exact: true }).click();
  await p.locator('.stage img.roam-media').first().waitFor();
  assert.ok(
    await p.getByLabel('引用到对话').isEnabled(),
    'a working engine must re-enable quoting after fallback',
  );
  await p.close();
}

async function stalledLeave() {
  const p = await b.newPage();
  await editor(p);
  await p.getByLabel('审片', { exact: true }).click();
  await p.locator('.audioClip').nth(1).waitFor();
  await p.evaluate(() => {
    const render = OfflineAudioContext.prototype.startRendering;
    OfflineAudioContext.prototype.startRendering = async function () {
      const buffer = await render.call(this);
      await new Promise<void>((ok) => {
        window.addEventListener('release', () => ok(), { once: true });
        document.body.dataset.rendering = 'yes';
      });
      requestAnimationFrame(() =>
        requestAnimationFrame(() => (document.body.dataset.done = 'yes')),
      );
      return buffer;
    };
  });
  await p.clock.install();
  await p.getByLabel('下载合成包').click();
  await p.locator('[data-rendering=yes]').waitFor();
  await p.getByLabel('分镜', { exact: true }).click();
  await p.getByText(/已取消导出/).waitFor();
  await p.clock.fastForward(61000);
  await p.getByText(/导出超时/).waitFor();
  await p.evaluate(() => window.dispatchEvent(new Event('release')));
  await p.locator('[data-done=yes]').waitFor();
  await p.getByLabel('审片', { exact: true }).click();
  assert.equal(
    await p.getByLabel('下载合成包').isEnabled(),
    true,
    'settled rendering must release the export lock',
  );
  await p.close();
}
async function keyboardSelect() {
  const p = await b.newPage();
  await editor(p);
  await p.getByLabel('分镜', { exact: true }).click();
  const choose = p.getByRole('button', { name: '选择镜头 02：穿过浪壁', exact: true });
  await choose.focus();
  await p.keyboard.press('Enter');
  assert.match(await p.locator('aside .row b').first().innerText(), /镜头 02/);
  assert.equal(await choose.getAttribute('aria-pressed'), 'true');
  await p.close();
}
async function seekGate(engine: 'HyperFrames' | 'Remotion') {
  const p = await b.newPage();
  await editor(p, true);
  await p.locator('.audioClip').nth(1).waitFor();
  if (engine === 'Remotion') {
    await p.getByRole('button', { name: engine, exact: true }).click();
    await p.locator('.stage img.roam-media').first().waitFor();
  }
  await p.getByLabel('引用到对话').waitFor();
  await p.waitForFunction(
    () => !document.querySelector<HTMLButtonElement>('[aria-label="引用到对话"]')!.disabled,
  );
  await p.evaluate(() => {
    const pending: Array<FrameRequestCallback | null> = [];
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      pending.push(cb);
      return pending.length;
    };
    window.cancelAnimationFrame = (id: number) => {
      pending[id - 1] = null;
    };
    (window as unknown as { __pendingRafs: typeof pending }).__pendingRafs = pending;
  });
  const disabled = await p
    .locator('.track button')
    .nth(2)
    .evaluate(async (button) => {
      button.click();
      await Promise.resolve();
      await new Promise((ok) => setTimeout(ok, 0));
      return document.querySelector<HTMLButtonElement>('[aria-label="引用到对话"]')!.disabled;
    });
  assert.equal(disabled, true, `${engine}: quote must pause while seeking`);
  await p.waitForFunction(() =>
    (window as unknown as { __pendingRafs: Array<FrameRequestCallback | null> }).__pendingRafs.some(
      Boolean,
    ),
  );
  assert.equal(await p.getByLabel('引用到对话').isDisabled(), true);
  await p.evaluate(() => {
    const pending = (window as unknown as { __pendingRafs: Array<FrameRequestCallback | null> })
      .__pendingRafs;
    for (let pass = 0; pass < 4; pass++) {
      for (const cb of pending.splice(0)) cb?.(performance.now());
    }
  });
  await p.waitForFunction(
    () => !document.querySelector<HTMLButtonElement>('[aria-label="引用到对话"]')!.disabled,
  );
  await p.close();
}
try {
  for (const test of [
    importing,
    boundary,
    staleDownload,
    async function stalledExport() {
      await staleDownload(true);
    },
    startAudio,
    lastPause,
    stalledLeave,
    layout,
    offset,
    muted,
    async function timeout() {
      await muted(true);
    },
    fallback,
    keyboardSelect,
    async function seekHyperFrames() {
      await seekGate('HyperFrames');
    },
    async function seekRemotion() {
      await seekGate('Remotion');
    },
  ]) {
    try {
      await test();
      console.log('pass', test.name);
    } catch (e) {
      console.error(test.name, (e as Error).message.slice(0, 280));
      process.exitCode = 1;
    }
  }
} finally {
  await b.close();
}
