// Browser-only regression tests: never open a user's Roam profile or use live media.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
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
async function shotFlow() {
  const page = await b.newPage({ reducedMotion: 'no-preference' });
  await editor(page);
  const flow = page.locator('.shot-flow');
  const output = page.locator('.react-flow__node[data-id="out"]');
  await output.hover();
  assert.equal(await flow.count(), 0);
  await output.click({ position: { x: 25, y: 50 } });
  await page.mouse.move(10, 10);
  // A vertical SVG stroke has zero bounding-box width even when painted.
  const audio = flow.nth(3).locator('path').first();
  await audio.waitFor({ state: 'attached' });
  assert.ok(
    await audio.evaluate(
      (p: SVGPathElement) => p.getTotalLength() > 0 && getComputedStyle(p).stroke !== 'none',
    ),
  );
  assert.equal(await flow.count(), 4);
  await page.locator('.react-flow__node[data-id="1"]').click({ position: { x: 25, y: 50 } });
  assert.equal(await page.locator('aside').count(), 0);
  await page.mouse.move(10, 10);
  await flow.nth(2).waitFor({ state: 'detached' });
  assert.equal(await flow.count(), 2);
  const pulse = flow.first().locator('path').first();
  const offset = () => pulse.evaluate((el) => getComputedStyle(el).strokeDashoffset);
  const before = await offset();
  await page.waitForFunction(
    (v) => getComputedStyle(document.querySelector('.shot-flow path')!).strokeDashoffset !== v,
    before,
  );
  // Drag the last shot below the references so the middle shot blocks its way to the output.
  await page.getByLabel('画布设置').click();
  await page.getByLabel('连线', { exact: true }).selectOption({ label: '绕开节点' });
  const node = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
  const last = await node('2').boundingBox();
  const reference = await node('ref').boundingBox();
  assert.ok(last && reference);
  await page.mouse.move(last.x + 34, last.y + 10);
  await page.mouse.down();
  await page.mouse.move(reference.x + 34, reference.y + reference.height + 26, { steps: 12 });
  await page.mouse.up();
  const obstacle = await node('1').boundingBox();
  const moved = await node('2').boundingBox();
  assert.ok(obstacle && moved && moved.x + moved.width < obstacle.x);
  const clear = await page
    .locator('.react-flow__edge[data-id="2:out"] path')
    .first()
    .evaluate((path: SVGPathElement, box) => {
      const matrix = path.getScreenCTM()!;
      for (let i = 0; i < path.getTotalLength(); i += 2) {
        const { x, y } = path.getPointAtLength(i).matrixTransform(matrix);
        if (x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height) return false;
      }
      return true;
    }, obstacle);
  assert.ok(clear);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await flow.first().locator('path').first().waitFor({ state: 'hidden' });
  await page.keyboard.press('Escape');
  await flow.first().waitFor({ state: 'detached' });
  await page.close();
}

async function references() {
  const page = await b.newPage({ viewport: { width: 484, height: 820 } });
  await editor(page);
  const tab = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await tab('分镜');
  await page.locator('.sources summary').click();
  await page.getByLabel('导入参考', { exact: true }).setInputFiles('assets/1.jpg');
  const ref = page.getByRole('checkbox', { name: /角色.*1.jpg/ });
  await ref.waitFor();
  assert.ok(await ref.isChecked());
  await tab('选择镜头 02：穿过浪壁');
  await page.locator('.sources summary').click();
  await ref.check();
  await page.getByLabel('上移', { exact: true }).nth(1).click();
  await tab('保存到本机');
  await page.getByText('已保存到本机').waitFor();
  await page.reload();
  const asset = page.locator('.react-flow__node').filter({ hasText: '1.jpg' });
  await asset.click();
  await page.locator('.shot-flow').nth(1).waitFor();
  assert.equal(await page.locator('.shot-flow').count(), 2);
  assert.ok(await asset.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth > 0));
  await tab('画布小地图');
  await page.locator('.react-flow__minimap').waitFor();
  await page.getByLabel('画布设置').click();
  await page.getByLabel('连线', { exact: true }).click({ trial: true });
  for (const mode of ['合并', '绕开节点', '隐藏', '默认']) {
    await page.getByLabel('连线', { exact: true }).selectOption({ label: mode });
    assert.equal(await page.locator('.shot-flow').count(), mode === '隐藏' ? 0 : 2);
  }
  await page.close();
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
  await page.getByLabel('导入候选版本').setInputFiles('assets/0.jpg');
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
  await p.getByLabel('预览引擎').selectOption('Remotion');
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
function videoFixture(seconds: number) {
  return {
    name: 'motion.mp4',
    mimeType: 'video/mp4',
    buffer: execFileSync(
      'ffmpeg',
      [
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        `testsrc2=size=640x360:rate=30:duration=${seconds}`,
        '-c:v',
        'libx264',
        '-movflags',
        'frag_keyframe+empty_moov',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { timeout: 10000, maxBuffer: 4 * 1024 ** 2 },
    ),
  };
}
async function legacyDraft() {
  const page = await b.newPage();
  await editor(page);
  await page.getByLabel('片头文字').fill('Keep my draft');
  await page.getByLabel('保存到本机').click();
  await page.getByText('已保存到本机').waitFor();
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('amaster.video-studio');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const tx = db.transaction('projects', 'readwrite');
    const store = tx.objectStore('projects');
    const read = store.get('qa');
    read.onsuccess = () => {
      const draft = read.result;
      delete draft.videoFrames;
      draft.files.set('broken', new Blob(['broken'], { type: 'video/mp4' }));
      draft.shots[0].pics.push('broken');
      store.put(draft, 'qa');
    };
    db.close();
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  });
  await page.reload();
  assert.equal(await page.getByLabel('片头文字').inputValue(), 'Keep my draft');
  await page.getByLabel('分镜', { exact: true }).click();
  await page.locator('.takes button').filter({ hasText: '时长未知' }).click();
  await page.getByLabel('审片', { exact: true }).click();
  await page.getByLabel('下载合成包').click();
  await page.getByText(/当前版本中有时长未知/).waitFor();
  await page.getByLabel('分镜', { exact: true }).click();
  await page.getByLabel('移除当前版本').click();
  await page.getByLabel('保存到本机').click();
  await page.getByText('已保存到本机').waitFor();
  await page.reload();
  await page.getByLabel('分镜', { exact: true }).click();
  assert.equal(await page.locator('.takes button').count(), 3);
  await page.close();
}

async function shorterTake() {
  const page = await b.newPage();
  await editor(page);
  await page.getByLabel('分镜', { exact: true }).click();
  await page.evaluate(() => {
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!;
    Object.defineProperty(HTMLVideoElement.prototype, 'src', {
      configurable: true,
      set(value) {
        Reflect.deleteProperty(HTMLVideoElement.prototype, 'src');
        window.addEventListener('release-video', () => src.set!.call(this, value), { once: true });
      },
    });
  });
  await page.getByLabel('导入候选版本').setInputFiles(videoFixture(2));
  await page.getByLabel('审片', { exact: true }).click();
  await page.locator('.playhead').press('End');
  await page.getByText('F360 / 360', { exact: true }).waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('release-video')));
  await page.getByText('F300 / 300', { exact: true }).waitFor();
  assert.match(await page.locator('.transport code').innerText(), /^00:09\.9/);
  assert.ok(await page.locator('.track i').evaluate((el) => parseFloat(el.style.left) < 100));
  await page.close();
}

async function switchVideoEngine() {
  const p = await b.newPage();
  await editor(p, true);
  const click = (name: string) => p.getByRole('button', { name, exact: true }).click();
  await click('展开工作台');
  await click('分镜');
  await p.getByLabel('导入候选版本').setInputFiles(videoFixture(4));
  await p.locator('aside video.still').waitFor();
  await click('返回预览');
  const enabled = p.locator('button[aria-label="引用到对话"]:enabled');
  await enabled.waitFor();
  await p.locator('.playhead').press('Home');
  await p.keyboard.press('Shift+ArrowRight');
  await enabled.waitFor();
  assert.match(await p.locator('.frameCount').innerText(), /F31 /);
  for (const engine of ['Remotion', 'HyperFrames']) {
    const first = await p.evaluate((engine) => {
      const select = document.querySelector<HTMLSelectElement>('[aria-label="预览引擎"]')!;
      const quote = document.querySelector<HTMLButtonElement>('[aria-label="引用到对话"]')!;
      return new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          if (quote.disabled) return;
          observer.disconnect();
          clearTimeout(timeout);
          const player = document.querySelector('hyperframes-player') as
            | (HTMLElement & { iframeElement: HTMLIFrameElement })
            | null;
          const root = player?.iframeElement.contentDocument ?? document.querySelector('.stage');
          const video = root?.querySelector('video.roam-media');
          resolve(
            Boolean(
              video &&
                !video.seeking &&
                video.readyState >= 2 &&
                Math.abs(video.currentTime - 1) < 1 / 30 &&
                video.getVideoPlaybackQuality().totalVideoFrames > 0,
            ),
          );
        });
        observer.observe(quote, { attributes: true, attributeFilter: ['disabled'] });
        select.value = engine;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        const timeout = setTimeout(() => {
          observer.disconnect();
          resolve('timeout');
        }, 4000);
      });
    }, engine);
    assert.equal(first, true, engine + ' must decode the selected frame before enabling quotes');
  }
  // Start playback before the replacement player's readiness check finishes.
  for (const engine of ['Remotion', 'HyperFrames']) {
    const before = await p.locator('.frameCount').innerText();
    await p.evaluate((engine) => {
      const select = document.querySelector<HTMLSelectElement>('[aria-label="预览引擎"]')!;
      select.value = engine;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      queueMicrotask(() =>
        document.querySelector<HTMLButtonElement>('[aria-label="播放"]')!.click(),
      );
    }, engine);
    await p.waitForFunction(
      (text) => document.querySelector('.frameCount')?.textContent !== text,
      before,
    );
    await click('暂停');
    await enabled.waitFor();
  }
  await p.close();
}

async function failedSeek() {
  const p = await b.newPage();
  await editor(p, true);
  await p.getByLabel('预览引擎').selectOption('Remotion');
  const quote = p.locator('button[aria-label="引用到对话"]:enabled');
  await quote.waitFor();
  await p.evaluate(async () => {
    const raf = window.requestAnimationFrame;
    window.requestAnimationFrame = () => 0;
    try {
      document.querySelector<HTMLButtonElement>('[aria-label="下一帧"]')!.click();
      await Promise.resolve();
      document.querySelector<HTMLButtonElement>('[aria-label="播放"]')!.click();
      await Promise.resolve();
      document.querySelector('.stage img.roam-media')!.dispatchEvent(new Event('error'));
    } finally {
      window.requestAnimationFrame = raf;
    }
  });
  await p.getByRole('alert').waitFor();
  assert.equal(await p.locator('.playToggle').getAttribute('aria-label'), '播放');
  const frame = await p.locator('.frameCount').innerText();
  await p.getByText('重试', { exact: true }).click();
  await quote.waitFor();
  assert.equal(await p.locator('.playToggle').getAttribute('aria-label'), '播放');
  assert.equal(await p.locator('.frameCount').innerText(), frame);
  await p.close();
}

async function seekGate(engine: 'HyperFrames' | 'Remotion') {
  const p = await b.newPage();
  await editor(p, true);
  await p.locator('.audioClip').nth(1).waitFor();
  if (engine === 'Remotion') {
    await p.getByLabel('预览引擎').selectOption(engine);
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
    legacyDraft,
    shorterTake,
    switchVideoEngine,
    shotFlow,
    references,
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
    failedSeek,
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
