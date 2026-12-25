// Use a fresh browser state and an empty session in a disposable Chinese Roam instance.
import { strict as assert } from 'node:assert';
import { chromium } from 'playwright-core';

const [chat, storageState, screenshot] = process.argv.slice(2);
const app = new URL(chat);
assert.equal(app.hostname, '127.0.0.1');
assert.ok(
  storageState && app.pathname.startsWith('/w/') && app.searchParams.get('app') === 'pi.coding.app',
);
app.searchParams.set('app', 'amaster.video-studio.studio');
const b = await chromium.launch({ channel: 'chrome' });
try {
  const page = await b.newPage({
    storageState,
    locale: 'zh-CN',
    viewport: { width: 1500, height: 900 },
  });
  page.setDefaultTimeout(6500);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.name));
  await page.goto(chat);
  const open = page.getByRole('button', { name: '视频预览', exact: true });
  const composer = page.locator('[data-message]');
  const frame = page.locator('iframe[title="视频预览"]');
  const preview = frame.contentFrame();
  const button = (name: string) => preview.getByRole('button', { name, exact: true });
  await page.getByLabel('添加视图', { exact: true }).first().click();
  await page.getByRole('menuitem', { name: '视频预览' }).click();
  await button('展开工作台').waitFor();
  await open.click();
  assert.equal(await frame.count(), 1);
  const area = await frame.boundingBox(),
    chatArea = await composer.boundingBox();
  assert.ok(area && chatArea && area.x > chatArea.x + chatArea.width && area.height > 600);
  await button('下一镜').click();
  await button('下一帧').click();
  await button('引用到对话').click();
  await composer.filter({ hasText: '镜头 2 · V1 · 第 122 帧 · 4.033s' }).waitFor();
  assert.equal(await composer.evaluate((e) => e === document.activeElement), true);
  await page.keyboard.insertText('这里的转场再慢一点，保留海浪声。');
  if (screenshot) await page.screenshot({ path: screenshot, quality: 93 });
  await button('展开工作台').click();
  await button('画布').click();
  await preview.locator('.react-flow__node[data-id="1"]').click();
  assert.doesNotMatch(await composer.innerText(), /画布 ·/);
  await button('引用到对话').click();
  await composer.filter({ hasText: '画布 · 镜头 2 · V1 · 穿过浪壁 · 参考 色彩参考' }).waitFor();
  assert.match(await composer.innerText(), /这里的转场再慢一点/);
  assert.equal(await composer.evaluate((e) => e === document.activeElement), true);
  await preview.getByLabel('片头文字').fill('SIDE');
  await button('返回预览').click();
  await preview.getByText('SIDE', { exact: true }).first().waitFor();
  await button('保存到本机').click();
  await preview.getByText('已保存到本机').waitFor();
  await button('播放').click();
  await preview.locator('code').filter({ hasText: '00:05.' }).waitFor();
  await page.getByLabel('添加视图', { exact: true }).last().click();
  await page.getByRole('menuitem', { name: '更改', exact: true }).click();
  await frame.waitFor({ state: 'hidden' });
  await preview.locator('button[aria-label="播放"]').waitFor({ state: 'attached' });
  await open.click();
  await button('播放').waitFor();
  await page.getByLabel('关闭视频预览', { exact: true }).click();
  await frame.waitFor({ state: 'detached' });
  await page.goto(app.href);
  const full = page.frameLocator('iframe[title="视频工作台"]');
  assert.equal(await full.getByLabel('片头文字').inputValue(), 'SIDE');
  await full.getByLabel('片头文字').fill('APP');
  await full.getByLabel('保存到本机').click();
  await full.getByText('已保存到本机').waitFor();
  await page.goto(chat);
  await open.click();
  await preview.getByText('APP', { exact: true }).first().waitFor();
  assert.deepEqual(errors, []);
  console.log(
    'Passed: menu, composer button, right-side placement, draft only, hidden pause, shared saved edits in both directions',
  );
} finally {
  await b.close();
}
