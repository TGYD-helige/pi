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
  const context = await browser.newContext({
    storageState,
    locale: 'zh-CN',
    viewport: { width: 1500, height: 920 },
  });
  const page = await context.newPage();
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
  const composer = page.locator('[data-message]');
  const quote = pane.getByLabel('引用到对话', { exact: true });
  await quote.click();
  const first = '任务 demo · 镜头 1 · V1 · 第 1 帧 · 预览时间 0.000s';
  await composer.filter({ hasText: first }).waitFor();
  await pane.getByLabel('下一镜', { exact: true }).click();
  await pane.getByText('02 · a', { exact: true }).waitFor();
  await pane.getByLabel('打开生成任务').click();
  await pane.getByText('clip', { exact: true }).click();
  await pane.getByText('01 · clip', { exact: true }).waitFor();
  await quote.click();
  await composer
    .filter({ hasText: '任务 single/clip · 镜头 1 · V1 · 第 1 帧 · 预览时间 0.000s' })
    .waitFor();
  assert.ok((await composer.innerText()).includes(first));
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
  await title.fill('KeepMe');
  await full.getByLabel('保存到本机').click();
  await full.getByText('已保存到本机').waitFor();
  await full.getByLabel('打开生成任务').click();
  await full.getByText('管理本地草稿').click();
  const remove = full.getByRole('button', { name: '删除本地草稿 single/clip' });
  await remove.click();
  await full.getByRole('button', { name: '取消', exact: true }).click();
  await remove.click();
  const confirm = full.getByRole('button', { name: '确认删除', exact: true });
  await confirm.waitFor();
  const other = await page.context().newPage();
  other.setDefaultTimeout(8000);
  await other.goto(app.href);
  const second = other.frameLocator('iframe[title="视频工作台"]');
  await second.getByLabel('打开生成任务').click();
  await second.getByText('clip', { exact: true }).click();
  await second.locator('dialog').waitFor({ state: 'hidden' });
  await second.getByLabel('片头文字').fill('NewerClip');
  await second.getByLabel('保存到本机').click();
  await second.getByText('已保存到本机').waitFor();
  await confirm.click();
  await full.getByText('草稿已变化，请重新确认删除').waitFor();
  await remove.click();
  await confirm.click();
  await full.getByText('已删除本地草稿').waitFor();
  await full.getByText(/返回任务列表/).click();
  await full.getByText('clip', { exact: true }).click();
  await full.locator('dialog').waitFor({ state: 'hidden' });
  assert.equal(await title.inputValue(), 'clip');
  await full.getByLabel('保存到本机').click();
  await full.getByText('已保存到本机').waitFor();
  await second.getByLabel('片头文字').fill('Stale');
  await second.getByLabel('保存到本机').click();
  await second.getByText(/其他窗口已保存/).waitFor();
  await other.close();
  await full.getByLabel('打开生成任务').click();
  await full.getByLabel('任务相对目录').fill('campaign/demo');
  await full.getByRole('button', { name: '打开', exact: true }).click();
  await full.locator('dialog').waitFor({ state: 'hidden' });
  assert.equal(await title.inputValue(), 'KeepMe');
  console.log(
    'Passed ordered batch, single clip, cross-view persistence and isolated workspace draft',
  );
} finally {
  await browser.close();
}
