import assert from 'node:assert/strict';
import { clips, listJobs, readJob, renderedVideo } from '../host/jobs.ts';

const entries = new Map<string, string | null>([
  ['/work/.video-gen', null],
  ['/work/.video-gen/single', null],
  ['/work/.video-gen/single/clip', null],
  ['/work/.video-gen/demo', null],
  ['/work/.video-gen/busy', null],
  [
    '/work/.video-gen/busy/manifest.json',
    JSON.stringify({ kind: 'render', jobId: 'busy', state: 'rendering' }),
  ],
  [
    '/work/.video-gen/single/clip/manifest.json',
    JSON.stringify({ kind: 'single', jobId: 'clip', state: 'done' }),
  ],
  [
    '/work/.video-gen/demo/manifest.json',
    JSON.stringify({
      kind: 'render',
      jobId: 'demo',
      state: 'done',
      shots: { a: { state: 'done' }, b: { state: 'done' } },
    }),
  ],
  [
    '/work/.video-gen/demo/render-input.json',
    JSON.stringify({ shots: [{ id: 'b' }, { id: 'a' }] }),
  ],
]);
let size = 10;
let downloads = 0;
const files = {
  async download() {
    downloads++;
    return { url: 'data:video/mp4,0123456789' };
  },
  async entry({ folder, name }: { folder: string; name: string }) {
    const path = `${folder}/${name}`;
    return entries.has(path)
      ? {
          kind: 'present',
          entry: {
            path,
            kind: entries.get(path) === null ? 'directory' : 'file',
            size: name.endsWith('.mp4') ? size : 10,
            modified: 1,
          },
        }
      : { kind: 'absent' };
  },
  async read({ path }: { path: string }) {
    return { kind: 'text', text: entries.get(path) };
  },
} as never;
const ctx = { abortSignal: new AbortController().signal } as never;
const listing = async (folder: string) => ({
  rows: [...entries.keys()]
    .filter(
      (k) =>
        entries.get(k) === null &&
        k.startsWith(`${folder}/`) &&
        !k.slice(folder.length + 1).includes('/'),
    )
    .map((k) => ({ name: k.slice(folder.length + 1), kind: 'directory', modified: 1 })),
  moreAfter: false,
});
const { jobs } = await listJobs(files, '/work', ctx, listing);
assert.deepEqual(jobs.map((j) => j.key).sort(), ['demo', 'single/clip']);
assert.deepEqual((await readJob(files, '/work', 'demo', ctx)).shots, ['b', 'a']);
await assert.rejects(readJob(files, '/work', '../escape', ctx));
entries.set(
  '/work/.video-gen/demo/render-input.json',
  JSON.stringify({ shots: [{ id: '../escape' }] }),
);
await assert.rejects(readJob(files, '/work', 'demo', ctx));
const root = '/work/.video-gen';
for (const key of ['single', 'campaign/demo', 'single/demo']) {
  entries.set(`${root}/campaign`, null);
  entries.set(`${root}/${key}`, null);
  entries.set(
    `${root}/${key}/manifest.json`,
    JSON.stringify({
      kind: 'render',
      state: 'done',
      jobId: key.split('/').at(-1),
      shots: { x: { state: 'done' } },
    }),
  );
  entries.set(`${root}/${key}/render-input.json`, JSON.stringify({ shots: [{ id: 'x' }] }));
  assert.deepEqual((await readJob(files, '/work', key, ctx)).shots, ['x']);
}
for (const invalid of ['../demo', '/demo', 'foo/../demo', 'foo\\demo', 'single//clip'])
  await assert.rejects(readJob(files, '/work', invalid, ctx));

assert.ok(
  (await listJobs(files, '/work', ctx, listing)).jobs.some((j) => j.key === 'single' && !j.single),
);
for (let i = 0; i < 41; i++) entries.set(`${root}/other${i}`, null);
assert.equal((await listJobs(files, '/work', ctx, listing)).partial, true);

for (const count of [11, 12, 13]) {
  const shots = Array.from({ length: count }, (_, i) => ({ id: `s${i}` }));
  entries.set(`${root}/demo/render-input.json`, JSON.stringify({ shots }));
  entries.set(
    `${root}/demo/manifest.json`,
    JSON.stringify({
      kind: 'render',
      jobId: 'demo',
      state: 'done',
      shots: Object.fromEntries(shots.map((s) => [s.id, { state: 'done' }])),
    }),
  );
  const result = readJob(files, '/work', 'demo', ctx);
  if (count > 12) await assert.rejects(result);
  else assert.equal((await result).shots.length, count);
}
entries.set(`${root}/single/clip/video.mp4`, 'clip');
for (size of [0, 64 * 1024 ** 2 + 1])
  await assert.rejects(clips(files, '/work', 'single/clip', ctx));
assert.equal(downloads, 0);
size = 11;
await assert.rejects(clips(files, '/work', 'single/clip', ctx), /Video changed/);
size = 10;
assert.equal((await clips(files, '/work', 'single/clip', ctx))[0].size, 10);
const stopped = { abortSignal: AbortSignal.abort() } as never;
await assert.rejects(listJobs(files, '/work', stopped, listing), { name: 'AbortError' });

for (const path of ['shots', 'shots/x']) entries.set(`${root}/campaign/demo/${path}`, null);
entries.set(`${root}/campaign/demo/shots/x/video.mp4`, 'clip');
const expected = '84d89877f0d4041efb6bf91a16f0248f2fd573e6af05c19f96bedb9f882f7882';
for (const videoHash of ['0'.repeat(64), 'bad', null, expected, undefined]) {
  entries.set(
    `${root}/campaign/demo/manifest.json`,
    JSON.stringify({
      kind: 'render',
      jobId: 'demo',
      state: 'done',
      shots: { x: { state: 'done', videoHash } },
    }),
  );
  const result = clips(files, '/work', 'campaign/demo', ctx);
  if (videoHash === expected || videoHash === undefined) assert.equal((await result)[0].name, 'x');
  else await assert.rejects(result, { reason: 'hashMismatch', shot: 'x' });
}
entries.set(
  `${root}/campaign/demo/manifest.json`,
  JSON.stringify({
    kind: 'render',
    jobId: 'demo',
    state: 'done',
    shots: { x: { state: 'done', source: 'local' } },
  }),
);
await assert.rejects(clips(files, '/work', 'campaign/demo', ctx), { reason: 'missingHash' });

// The final can be reviewed even when source clips are missing or no longer editable.
const demo = `${root}/campaign/demo`;
const manifest = (finalVideoHash?: string) =>
  JSON.stringify({
    kind: 'render',
    jobId: 'demo',
    state: 'done',
    finalVideoHash,
    finalVideoPath: '/unrelated/secret.mp4',
  });
entries.set(`${demo}/manifest.json`, manifest(expected));
entries.set(`${demo}/final_video.mp4`, 'output');
assert.equal((await renderedVideo(files, '/work', 'campaign/demo', ctx)).size, 10);
entries.set(`${demo}/render-input.json`, JSON.stringify({ assembly: { type: 'timeline' } }));
await assert.rejects(renderedVideo(files, '/work', 'campaign/demo', ctx));
entries.set(`${demo}/assembly`, null);
entries.set(`${demo}/assembly/final_video.mp4`, 'output');
assert.equal((await renderedVideo(files, '/work', 'campaign/demo', ctx)).size, 10);
entries.set(`${demo}/manifest.json`, manifest('0'.repeat(64)));
await assert.rejects(renderedVideo(files, '/work', 'campaign/demo', ctx), {
  reason: 'hashMismatch',
});
entries.set(`${demo}/manifest.json`, manifest());
await assert.rejects(renderedVideo(files, '/work', 'campaign/demo', ctx), {
  reason: 'invalidHash',
});
assert.equal((await renderedVideo(files, '/work', 'single/clip', ctx)).size, 10);
await assert.rejects(renderedVideo(files, '/work', '../demo', ctx));
await assert.rejects(renderedVideo(files, '/work', 'busy', ctx));

for (const kind of ['compose', 'timeline', 'remotion', 'hyperframes']) {
  const dir = `${root}/${kind}`;
  const project = kind === 'remotion' || kind === 'hyperframes';
  entries.set(dir, null);
  entries.set(
    `${dir}/${project ? `${kind}-` : ''}manifest.json`,
    JSON.stringify({
      kind,
      ...(!project && { jobId: kind, state: 'done' }),
      finalVideoHash: expected,
    }),
  );
  entries.set(`${dir}/final_video.mp4`, 'video');
  assert.equal((await renderedVideo(files, '/work', kind, ctx)).size, 10);
  await assert.rejects(readJob(files, '/work', kind, ctx));
}

entries.set(`${demo}/manifest.json`, manifest(expected));
const beforeOversize = downloads;
size = 256 * 1024 ** 2 + 1;
await assert.rejects(renderedVideo(files, '/work', 'campaign/demo', ctx), { reason: 'sizeLimit' });
assert.equal(downloads, beforeOversize);
size = 10;
entries.set(`${demo}/assembly/final_video.mp4`, null);
await assert.rejects(renderedVideo(files, '/work', 'campaign/demo', ctx));
assert.equal(downloads, beforeOversize);
