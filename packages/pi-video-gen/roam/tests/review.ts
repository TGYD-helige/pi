// Offline work-machine bridge with real, unequal MP4s and a separate rendered output.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { unzipSync } from 'fflate';
import { chromium } from 'playwright-core';

function mp4(color: string, seconds: number) {
  return execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:s=320x180:r=30:d=${seconds}`,
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    'frag_keyframe+empty_moov',
    '-f',
    'mp4',
    'pipe:1',
  ]).toString('base64');
}
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
  page.setDefaultTimeout(6000);
  await page.route('http://localhost/editor', (r) =>
    r.fulfill({ path: 'dist/editor.html', contentType: 'text/html' }),
  );
  await page.route('http://localhost/', (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: '<iframe src="/editor" width="1240" height="790"></iframe>',
    }),
  );
  await page.addInitScript(
    (data) => {
      if (window.parent !== window) return;
      window.addEventListener('message', ({ data: req, ports }) => {
        if (req.type !== 'pi-video:jobs') return;
        const clips = data.map(
          (b, i) =>
            new File([Uint8Array.from(atob(b), (c) => c.charCodeAt(0))], `s${i}`, {
              type: 'video/mp4',
            }),
        );
        ports[0].postMessage({
          data: !req.key
            ? { scope: 'fixture', jobs: [{ key: 'demo', modified: 1, single: false }] }
            : req.output
              ? clips[2]
              : clips.slice(0, 2),
        });
      });
    },
    [mp4('red', 1.5), mp4('blue', 2.5), mp4('green', 3)],
  );
  await page.goto('http://localhost/');
  const app = page.frameLocator('iframe').first();
  const click = (name: string) => app.getByRole('button', { name, exact: true }).first().click();
  await click('打开生成任务');
  await app.getByText('demo', { exact: true }).click();
  await app.locator('.jobs').waitFor({ state: 'hidden' });
  await app.getByLabel('片头文字').fill('');
  await click('保存到本机');
  await app.getByText('已保存到本机').waitFor();
  await click('审片');
  const frames = app.locator('.frameCount');
  assert.match(await frames.innerText(), /F1 \/ 120/);
  for (const engine of ['HyperFrames', 'Remotion']) {
    await app.getByLabel('预览引擎').selectOption(engine);
    await click('下一镜');
    await app.getByText('F46 / 120', { exact: true }).waitFor();
    const stage = app.locator('.stage > div').first();
    const end = Date.now() + 5000;
    let blue = false;
    while (!blue && Date.now() < end) {
      blue = await page.evaluate(
        async (data) => {
          const img = new Image();
          img.src = `data:image/png;base64,${data}`;
          await img.decode();
          const ctx = document.createElement('canvas').getContext('2d')!;
          ctx.drawImage(img, 0, 0, 1, 1);
          return ctx.getImageData(0, 0, 1, 1).data[2] > 220;
        },
        (await stage.screenshot()).toString('base64'),
      );
    }
    assert.ok(blue, engine);
    await click('上一帧');
    assert.match(await frames.innerText(), /F45 \/ 120/);
    assert.match(await app.locator('.track .chosen').innerText(), /s0/);
    await click('上一镜');
  }
  const [file] = await Promise.all([page.waitForEvent('download'), click('下载合成包')]);
  const zip = unzipSync(await readFile(await file.path()));
  assert.equal(zip['media/mix.wav'].length, 44 + 4 * 48000 * 4);
  const spec = JSON.parse(new TextDecoder().decode(zip['.video-gen/studio/timeline-input.json']));
  assert.deepEqual(
    spec.segments.map((s: { durationSec: number }) => s.durationSec),
    [1.5, 2.5],
  );
  await click('打开生成任务');
  await click('查看成片 demo');
  const video = app.locator('dialog video[controls]');
  await video.waitFor();
  await video.evaluate(async (v: HTMLVideoElement) => {
    if (!v.readyState) await new Promise((resolve) => (v.onloadedmetadata = resolve));
    if (Math.abs(v.duration - 3) > 0.1 || v.muted) throw Error('Wrong output');
    v.currentTime = 1;
  });
  await click('关闭成片');
  await video.waitFor({ state: 'detached' });
  await app.getByLabel('预览引擎').selectOption('HyperFrames');
  await app.locator('hyperframes-player').dispatchEvent('error');
  await app.getByText(/预览失败 · 查看成片/).click();
  await video.waitFor();
  await click('关闭成片');
  await video.waitFor({ state: 'detached' });
  await page.reload();
  await click('打开生成任务');
  await app.getByText('demo', { exact: true }).click();
  await app.locator('.jobs').waitFor({ state: 'hidden' });
  await click('审片');
  assert.match(await frames.innerText(), /F1 \/ 120/);
} finally {
  await browser.close();
}
