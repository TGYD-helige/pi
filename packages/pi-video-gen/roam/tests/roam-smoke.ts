// Run only against a disposable, signed-in Pi. Never use a real profile here.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { chromium } from 'playwright-core';

const [port, storageState, clip] = process.argv.slice(2);
assert(
  port && /^\d+$/.test(port) && storageState && clip,
  'Expected test port, isolated storage state, and MP4 fixture',
);
const origin = `http://127.0.0.1:${port}`;
assert.equal((await fetch(origin + '/x/pi-video-gen/editor')).status, 401);
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const p = await browser.newPage({
    locale: 'zh-CN',
    storageState,
    viewport: { width: 1440, height: 900 },
  });
  const errors: string[] = [];
  p.on('pageerror', (e) => errors.push(e.name));
  p.on('console', (msg) => {
    if (msg.type() === 'error' && /content security policy/i.test(msg.text())) errors.push('CSP');
  });
  p.setDefaultTimeout(9000);
  await p.goto(origin + '/?app=pi-video-gen.studio');
  const editor = p.frameLocator('iframe[title="视频工作台"]');
  const click = (name: string) => editor.getByRole('button', { name, exact: true }).first().click();
  await click('跟随系统 · 切换浅色');
  assert.equal(await editor.locator('html').getAttribute('data-theme'), 'light');
  await click('浅色 · 切换深色');
  await click('分镜');
  await click('添加镜头');
  await editor.getByLabel('导入候选版本').setInputFiles(clip);
  await editor.locator('aside video.still').waitFor();
  await editor.getByLabel('上移', { exact: true }).nth(1).click();
  const clipSeconds = Number(
    execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', clip],
      { encoding: 'utf8', timeout: 10000 },
    ),
  );
  assert(clipSeconds >= 2 && clipSeconds <= 6, 'Use a 2–6 second video fixture');
  const frames = 360 + Math.round(clipSeconds * 30);
  await click('审片');
  await click('下一帧');
  assert.equal(await editor.locator('.frameCount').innerText(), `F2 / ${frames}`);
  await p.keyboard.press('Shift+ArrowRight');
  assert.equal(await editor.locator('.frameCount').innerText(), `F32 / ${frames}`);
  await p.keyboard.press('ArrowLeft');
  assert.equal(await editor.locator('.frameCount').innerText(), `F31 / ${frames}`);
  await editor.getByLabel('导入旁白').setInputFiles('assets/shore.wav');
  await editor.getByText('对齐播放头').waitFor();
  await click('保存到本机');
  await editor.getByText('已保存到本机').waitFor();
  await p.reload();
  await editor.locator('.tile video').first().waitFor();
  assert.equal(await editor.locator('html').getAttribute('data-theme'), 'dark');
  await click('播放镜头 4');
  await editor.getByText('对齐播放头').waitFor();
  // Anchor the match to the playhead. The total duration follows in the same element.
  const advanced = editor.locator('.transport code').filter({ hasText: /^00:13\./ });
  await advanced.waitFor();
  await click('暂停');
  await editor.getByLabel('预览引擎').selectOption('Remotion');
  await editor.locator('.track button').nth(3).click();
  await editor.getByText(`F361 / ${frames}`, { exact: true }).waitFor();
  await click('播放');
  await advanced.waitFor();
  await click('暂停');
  const download = p.waitForEvent('download');
  await click('下载合成包');
  const zip = unzipSync(await readFile(await (await download).path()));
  const specPath = '.video-gen/studio/timeline-input.json';
  const spec = JSON.parse(strFromU8(zip[specPath]));
  assert.equal(spec.segments.length, 4);
  assert.equal(spec.bgmVolume, 1, 'do not attenuate a mastered mix');
  assert.equal(spec.segments[3].loop, true, 'match short video preview');
  assert.ok(zip['media/mix.wav'].some((v, i) => i > 44 && v));
  assert.ok(zip['media/shot-4.mp4']);
  assert.deepEqual(errors, []);
  if (process.argv.includes('--render')) {
    const { runTimeline } = await import('../../dist/timeline-render.js');
    const { ActiveJobs } = await import('../../dist/jobs/store.js');
    const cwd = await mkdtemp(join(tmpdir(), 'pi-video-studio-render-'));
    try {
      await mkdir(join(cwd, '.video-gen/studio'), { recursive: true });
      await mkdir(join(cwd, 'media'));
      for (const [name, bytes] of Object.entries(zip)) {
        if (
          name === specPath ||
          /^media\/(mix\.wav|shot-\d+\.(jpeg|png|webp|mp4|webm))$/.test(name)
        )
          await writeFile(join(cwd, name), bytes, { flag: 'wx' });
      }
      const result = await runTimeline({
        cwd,
        timelineSpecPath: specPath,
        settings: {},
        activeJobs: new ActiveJobs(cwd),
        signal: AbortSignal.timeout(120000),
      });
      const level = (file: string) => {
        const pcm = execFileSync(
          'ffmpeg',
          ['-v', 'error', '-i', file, '-vn', '-ac', '2', '-ar', '48000', '-f', 'f32le', '-'],
          { timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
        );
        const samples = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
        assert.ok(Math.abs(samples.length / 96000 - frames / 30) < 0.1);
        return 10 * Math.log10(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
      };
      const delta = level(result.finalVideoPath) - level(join(cwd, 'media/mix.wav'));
      assert.ok(Math.abs(delta) < 1, `Audio level changed by ${delta} dB`);
      assert.ok(Math.abs(result.durationSec - frames / 30) < 0.1);
      // A measured segment fits its source. Stretch a copy to exercise the exported loop flag.
      const loopPath = '.video-gen/loop/timeline-input.json';
      await mkdir(join(cwd, '.video-gen/loop'));
      const segment = { ...spec.segments[3], durationSec: clipSeconds + 1 };
      await writeFile(
        join(cwd, loopPath),
        JSON.stringify({
          output: { ...spec.output, resolution: '640x360' },
          segments: [segment],
        }),
      );
      const repeated = await runTimeline({
        cwd,
        timelineSpecPath: loopPath,
        settings: {},
        activeJobs: new ActiveJobs(cwd),
        signal: AbortSignal.timeout(60000),
      });
      const tail = execFileSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-ss',
          String(clipSeconds + 0.5),
          '-i',
          repeated.finalVideoPath,
          '-frames:v',
          '1',
          '-vf',
          'scale=1:1',
          '-pix_fmt',
          'rgb24',
          '-f',
          'rawvideo',
          '-',
        ],
        { timeout: 10000 },
      );
      assert.equal(tail.length, 3, 'expected a decoded frame beyond the source duration');
      console.log(`Composed ${result.durationSec}s; audio change ${delta.toFixed(2)} dB`);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
  console.log(
    'Roam: anonymous denial, themes, local MP4 and voice, save/reload, playback and export passed',
  );
} finally {
  await browser.close();
}
