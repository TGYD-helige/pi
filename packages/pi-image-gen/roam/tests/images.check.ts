import assert from 'node:assert/strict';
import { test } from 'node:test';
import { download, list, referencePath, verify } from '../host/images.ts';

import { en } from '../host/locales/en.ts';
import { zhHans } from '../host/locales/zh-Hans.ts';

const file = { kind: 'file', name: '浪 01.jpeg', modified: 1, size: 3 };
function fake(kind = 'directory') {
  return {
    entry: async ({ name }: { name: string }) => ({
      kind: 'present',
      entry: name === file.name ? file : { kind, path: name },
    }),
    download: async () => ({ url: 'data:,abcd' }),
  } as unknown as Parameters<typeof list>[0];
}
const ctx = {} as Parameters<typeof list>[2];
test('drafts references using CLI tool names', () => {
  const digest = 'a'.repeat(64);
  const reference = (
    name: string,
    action: 'edit' | 'quote' | 'video',
    stem: string,
    digest: string,
  ) => zhHans.referenceDraft(action, referencePath(name, action, digest), stem, digest);
  const edit = reference(file.name, 'edit', 'studio-test', digest);
  assert.match(edit, /"\.pi\/images\/浪 01.jpeg"/);
  assert.ok(edit.includes(zhHans.createDraft('studio-test')));
  assert.match(edit, /image_generate/);
  assert.ok(edit.includes(`imageSha256="${digest}"`));
  assert.ok(reference('hero_(final).jpg', 'video', '', digest).includes('hero_(final).jpg'));
  assert.ok(edit.includes('outputDir=".pi/images"'));
  assert.match(
    reference(file.name, 'video', '', digest),
    /video_generate.*firstFrame="\.pi\/images\/浪 01.jpeg"/,
  );
  assert.ok(reference(file.name, 'video', '', digest).includes(`firstFrameSha256="${digest}"`));
  for (const path of ['../x.jpg', 'x.png\n', 'a\\b.png', 'a"b.png', 'a.svg'])
    assert.throws(() => reference(path, 'quote', '', digest));
});
test('refuses a link or changed file before referencing and caps downloads', async () => {
  await assert.rejects(verify(fake('symlink'), '/tmp', file, ctx));
  await assert.rejects(verify(fake(), '/tmp', { ...file, modified: 2 }, ctx));
  await assert.rejects(download(fake(), '/tmp', file, ctx), RangeError);
});
test('selects recent images under both budgets and reports omissions', async () => {
  const rows = Array.from({ length: 30 }, (_, modified) => ({
    ...file,
    modified,
    name: `${modified}.png`,
  }));
  const read = (size: number) =>
    list(fake(), '/tmp', ctx, async () => ({
      rows: rows.map((row) => ({ ...row, size })),
      moreAfter: false,
    }));
  const page = await read(3);
  assert.equal(page.items.length, 24);
  assert.equal(page.items.at(-1)?.modified, 29);
  assert.equal(page.partial, true);
  assert.equal((await read(12 * 1024 ** 2)).items.length, 4);
  assert.equal((await read(13 * 1024 ** 2)).items.length, 0);
});
test('English drafts preserve file names, hashes and payment confirmation', () => {
  const digest = 'a'.repeat(64);
  const edit = en.referenceDraft(
    'edit',
    referencePath(file.name, 'edit', digest),
    'studio-test',
    digest,
  );
  assert.ok(edit.includes(`image=[".pi/images/浪 01.jpeg"] and imageSha256="${digest}"`));
  assert.ok(edit.includes(en.createDraft('studio-test')));
  const video = en.referenceDraft('video', referencePath(file.name, 'video', digest), '', digest);
  assert.match(video, /Confirm duration and cost before calling video_generate/);
  assert.ok(video.includes(`firstFrame=".pi/images/浪 01.jpeg" and firstFrameSha256="${digest}"`));
});
