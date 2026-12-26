import assert from 'node:assert/strict';
import { test } from 'node:test';
import { creation, download, list, reference, verify } from '../host/images.ts';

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
  const edit = reference(file.name, 'edit', 'studio-test');
  assert.match(edit, /"\.pi\/images\/浪 01.jpeg"/);
  assert.ok(edit.includes(creation('studio-test')));
  assert.match(edit, /image_generate/);
  assert.ok(reference('hero_(final).jpg', 'video', '').includes('hero_(final).jpg'));
  assert.ok(edit.includes('outputDir=".pi/images"'));
  assert.match(
    reference(file.name, 'video', ''),
    /video_generate.*firstFrame="\.pi\/images\/浪 01.jpeg"/,
  );
  for (const path of ['../x.jpg', 'x.png\n', 'a\\b.png', 'a"b.png', 'a.svg'])
    assert.throws(() => reference(path, 'quote', ''));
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
