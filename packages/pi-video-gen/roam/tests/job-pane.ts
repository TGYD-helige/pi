// Run only with a disposable Roam session containing the two offline jobs below.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const [chat, storageState] = process.argv.slice(2);
const app = new URL(chat);
assert.equal(app.hostname, '127.0.0.1');
assert.ok(storageState && app.searchParams.get('app') === 'pi.coding.app');
app.searchParams.set('app', 'amaster.video-studio.studio');
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({
    storageState,
    locale: 'zh-CN',
    viewport: { width: 1500, height: 920 },
  });
  page.setDefaultTimeout(8000);
  await page.goto(chat);
  await page.getByLabel('添加视图', { exact: true }).first().click();
  await page.getByRole('menuitem', { name: '视频预览' }).click();
  const pane = page.frameLocator('iframe[title="视频预览"]');
  await pane.getByLabel('打开生成任务').click();
  await pane.getByText('broken', { exact: true }).click();
  await pane.getByText(/无法解码/).waitFor();
  assert.equal(await pane.locator('.paneHeader > strong').innerText(), 'TIDAL');
  await pane.getByText('demo', { exact: true }).click();
  await pane.getByText('01 · b', { exact: true }).waitFor();
  await pane.locator('button[aria-label="引用到对话"]:enabled').waitFor();
  await pane.getByLabel('下一镜', { exact: true }).click();
  await pane.getByText('02 · a', { exact: true }).waitFor();
  await pane.getByLabel('打开生成任务').click();
  await pane.getByText('clip', { exact: true }).click();
  await pane.getByText('01 · clip', { exact: true }).waitFor();
  await pane.getByLabel('展开工作台').click();
  await pane.getByLabel('片头文字').fill('SavedClip');
  await pane.getByLabel('保存到本机').click();
  await pane.getByText('已保存到本机').waitFor();
  await page.goto(app.href);
  const full = page.frameLocator('iframe[title="视频工作台"]');
  const title = full.getByLabel('片头文字');
  assert.equal(await title.inputValue(), 'TIDAL');
  await full.getByLabel('打开生成任务').click();
  await full.getByText('clip', { exact: true }).click();
  await full.locator('dialog').waitFor({ state: 'hidden' });
  assert.equal(await title.inputValue(), 'SavedClip');
  await full.getByLabel('打开生成任务').click();
  await full.getByText('返回工作区草稿').click();
  await full.locator('dialog').waitFor({ state: 'hidden' });
  assert.equal(await title.inputValue(), 'TIDAL');
  await full.getByLabel('打开生成任务').click();
  await full.getByLabel('任务相对目录').fill('campaign/demo');
  await full.getByRole('button', { name: '打开', exact: true }).click();
  await full.locator('dialog').waitFor({ state: 'hidden' });
  assert.equal(await title.inputValue(), 'demo');
  console.log(
    'Passed ordered batch, single clip, cross-view persistence and isolated workspace draft',
  );
} finally {
  await browser.close();
}
