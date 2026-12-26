// Run against an isolated, signed-in local Pi with a disposable scratch conversation.
// node tests/roam-smoke.mjs <chat-url> <storage-state> <absolute playwright-core dir> <jpeg>
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile, writeFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
const [chat, storageState, driver, jpeg] = process.argv.slice(2);
const url = new URL(chat);
assert(url.hostname === '127.0.0.1' && url.searchParams.get('app') === 'pi.coding.app');
const { chromium } = createRequire(import.meta.url)(driver);
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({
    locale: 'zh-CN',
    storageState,
    viewport: { width: 1440, height: 900 },
  });
  page.setDefaultTimeout(14000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.name));
  await page.goto(chat);
  const composer = page.locator('[data-message]');
  await composer.waitFor();
  assert.equal((await composer.innerText()).trim(), '');
  await page.getByRole('button', { name: '图片预览', exact: true }).click();
  const f = page.frameLocator('iframe[title="图片预览"]');
  await f.locator('#empty').filter({ hasText: '导入参考图' }).waitFor({ state: 'attached' });
  assert.equal(await f.locator('[data-action=video]').count(), 1);
  const cwd = await f
    .locator('body')
    .evaluate(() => JSON.parse(decodeURIComponent(location.hash.slice(1).split('&')[0]))[2]);
  assert.match(cwd, /[/]scratch[/][a-f0-9-]+$/);
  const source = await readFile(jpeg);
  const before = await f.locator('#choices button').count();
  assert(before < 22);
  await f.locator('#file').setInputFiles(jpeg);
  await f.locator('#choices button').nth(before).waitFor();
  await f.locator('[data-action=edit]').click();
  await composer.filter({ hasText: '为参考图' }).waitFor();
  const edit = await composer.innerText();
  assert(edit.includes(`imageSha256="${createHash('sha256').update(source).digest('hex')}"`));
  const parent = edit.match(/"(\.pi\/images\/ref-[\da-f-]+\.jpeg)"/)[1];
  const stem = edit.match(/(studio-[\da-f-]+)/)[1];
  const photo = join(cwd, parent);
  assert.deepEqual(await readFile(photo), source);
  const child = join(cwd, '.pi', 'images', stem + '.jpg');
  await writeFile(child, source, { flag: 'wx' });
  await f
    .locator('#choices button')
    .nth(before + 1)
    .waitFor();
  // Simulate a second pane writing a newer brief and node position.
  const stateKey =
    'pi-image:' +
    (await f
      .locator('body')
      .evaluate(() => decodeURIComponent(location.hash.slice(1).split('&')[0])));
  await page.evaluate(
    ({ stateKey, parent }) => {
      const state = JSON.parse(localStorage.getItem(stateKey));
      localStorage.setItem(
        stateKey,
        JSON.stringify({ ...state, copy: 'Another pane', positions: { [parent]: [390, 15] } }),
      );
    },
    { stateKey, parent: parent.split('/').pop() },
  );
  await f.locator('#choices button.active').click();
  const latest = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), stateKey);
  assert.equal(latest.copy, 'Another pane');
  assert.deepEqual(latest.positions[parent.split('/').pop()], [390, 15]);
  await f.locator('#expand').click();
  await f.locator('.shot-flow').first().waitFor({ state: 'attached' });
  const flow = f.locator('.shot-flow path').first();
  assert.equal(await flow.evaluate((el) => getComputedStyle(el).animationName), 'shot-flow');
  const childIndex = await f.locator('.card.sel').getAttribute('data-i');
  await f.locator('.card[data-i="-1"] .tag').click();
  assert.equal(await f.locator('.shot-flow').count(), 0);
  await f.locator('.card[data-i="' + childIndex + '"] .photo').click();
  assert.equal(await flow.evaluate((el) => getComputedStyle(el).animationName), 'shot-flow');
  await f.locator('.card.sel .photo').dblclick();
  await f.locator('#modal[open]').waitFor({ timeout: 2500 });
  assert.equal(await f.locator('#heading').innerText(), stem + '.jpg');
  await f.locator('#close').click();
  await f.locator('#toggle').click();
  await f.locator('#panel [data-action=compare]').click();
  await f.locator('input[type=range]').press('ArrowRight');
  assert.equal(await f.locator('#line').evaluate((e) => e.style.left), '51%');
  await f.locator('#close').click();
  await f.locator('[data-action=quote]').click();
  await composer.filter({ hasText: '【参考图' }).waitFor();
  await f.locator('[data-action=video]').click();
  await composer.filter({ hasText: 'firstFrame=".pi/images/' + stem + '.jpg"' }).waitFor();
  const text = await composer.innerText();
  assert(text.includes(`firstFrameSha256="${createHash('sha256').update(source).digest('hex')}"`));
  assert(text.includes('firstFrame=".pi/images/' + stem + '.jpg"'));
  assert(text.includes(edit) && text.includes('【参考图 ".pi/images/' + stem + '.jpg"'));
  assert(await composer.evaluate((e) => e === document.activeElement));
  await utimes(child, new Date(0), new Date(0));
  await f.locator('[data-action=video]').click();
  await f.locator('#notice').filter({ hasText: '操作失败' }).waitFor();
  assert.equal(await composer.innerText(), text);
  await composer.fill('');
  url.searchParams.set('app', 'pi-image-gen.studio');
  await page.goto(url.href);
  const app = page.frameLocator('iframe[title="图片工作台"]');
  await app.locator('.shot-flow').first().waitFor({ state: 'attached' });
  assert.equal(await app.locator('[data-action=video]').count(), 1);
  await app.locator('[data-action=video]').click();
  assert((await app.locator('#stage textarea').inputValue()).includes(stem));
  assert.deepEqual(errors, []);
  console.log(
    'Image Studio: import, draft, branch, comparison, reference, stale file and app passed',
  );
} finally {
  await browser.close();
}
