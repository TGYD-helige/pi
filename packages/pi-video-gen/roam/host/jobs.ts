import type { Files } from '@earendil-works/pi-roam/v1/files';
import type { PlainAccess } from '@earendil-works/pi-roam/v1/web';

type Access = PlainAccess<typeof Files>;
type Context = Parameters<Access['entry']>[1];
const id = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const mib = 1024 ** 2;

// Walk fixed names through Files, which reports links as links. Never use paths from a manifest.
async function child(api: Access, folder: string, name: string, ctx: Context) {
  const result = await api.entry({ folder, name }, ctx);
  return result.kind === 'present' ? result.entry : undefined;
}
async function directory(api: Access, folder: string, name: string, ctx: Context) {
  const e = await child(api, folder, name, ctx);
  if (e?.kind !== 'directory') throw Error('Job directory missing');
  return e.path;
}
type IntegrityIssue =
  | 'outputOnly'
  | 'missingHash'
  | 'invalidHash'
  | 'sizeLimit'
  | 'insecure'
  | 'hashMismatch';
export class ShotIntegrityError extends Error {
  readonly reason: IntegrityIssue;
  readonly shot: string;
  constructor(reason: IntegrityIssue, shot = '') {
    super(reason);
    this.reason = reason;
    this.shot = shot;
  }
}
class SkipJob extends Error {}
class MissingRecord extends SkipJob {}
async function json(api: Access, folder: string, name: string, ctx: Context) {
  const e = await child(api, folder, name, ctx);
  if (!e) throw new MissingRecord();
  if (e.kind !== 'file' || e.size > mib) throw Error('Invalid job record');
  const content = await api.read({ path: e.path }, ctx);
  if (content.kind !== 'text') throw Error('Invalid job record');
  return { value: JSON.parse(content.text), modified: e.modified };
}
async function inspect(api: Access, folder: string, key: string, ctx: Context) {
  // Project engines publish their own completion record after renaming the MP4.
  // Never fall through to another manifest when an existing job is unfinished.
  for (const engine of ['', 'hyperframes', 'remotion']) {
    const name = engine ? `${engine}-manifest.json` : 'manifest.json';
    const record = await json(api, folder, name, ctx).catch((error) => {
      if (!(error instanceof MissingRecord)) throw error;
    });
    if (!record) continue;
    const { value: m, modified } = record;
    if (engine) {
      if (m?.kind !== engine) throw new SkipJob();
    } else if (
      m?.state !== 'done' ||
      !['single', 'render', 'compose', 'timeline'].includes(m.kind) ||
      (m.kind === 'single' && key !== `single/${m.jobId}`) ||
      m.jobId !== key.split('/').at(-1)
    )
      throw new SkipJob();
    const single = m.kind === 'single';
    return {
      single,
      outputOnly: !single && m.kind !== 'render',
      modified,
      states: m.shots,
      finalHash: m.finalVideoHash as unknown,
    };
  }
  throw new SkipJob();
}
type Folder = { name: string; kind: string; modified: number };
export async function listJobs(
  api: Access,
  folder: string,
  ctx: Context,
  listing: (path: string) => Promise<{ rows: readonly Folder[]; moreAfter: boolean }>,
) {
  const root = await child(api, folder, '.video-gen', ctx);
  const jobs: { key: string; modified: number; single: boolean; outputOnly: boolean }[] = [];
  let partial = false;
  if (!root) return { jobs, partial };
  if (root.kind !== 'directory') throw Error('Job directory unavailable');
  const singles = await child(api, root.path, 'single', ctx);
  for (const parent of [root, singles]) {
    if (parent?.kind !== 'directory') continue;
    const { rows, moreAfter } = await listing(parent.path);
    const candidates = rows
      .filter((e) => e.kind === 'directory' && id.test(e.name))
      .sort((a, b) => b.modified - a.modified);
    partial ||= moreAfter || candidates.length > 40;
    for (let start = 0; start < Math.min(candidates.length, 40); start += 4) {
      await Promise.all(
        candidates.slice(start, start + 4).map(async (entry) => {
          ctx.abortSignal?.throwIfAborted();
          try {
            const dir = await directory(api, parent.path, entry.name, ctx);
            const key = parent === root ? entry.name : `single/${entry.name}`;
            const { modified, single, outputOnly } = await inspect(api, dir, key, ctx);
            jobs.push({ key, modified, single, outputOnly });
          } catch (error) {
            ctx.abortSignal?.throwIfAborted();
            if (!(error instanceof SkipJob)) partial = true;
          }
        }),
      );
    }
  }
  return { jobs: jobs.sort((a, b) => b.modified - a.modified), partial };
}
async function jobDirectory(api: Access, folder: string, key: string, ctx: Context) {
  const parts = key.split('/');
  const name = parts.at(-1)!;
  if (
    key.length > 512 ||
    parts.length > 12 ||
    !id.test(name) ||
    parts.some(
      (part) => !part || part === '.' || part === '..' || part.includes('\0') || /[\\:]/.test(part),
    )
  )
    throw Error('Invalid job');
  let dir = await directory(api, folder, '.video-gen', ctx);
  for (const part of parts) dir = await directory(api, dir, part, ctx);
  return { dir, name, ...(await inspect(api, dir, key, ctx)) };
}
export async function readJob(api: Access, folder: string, key: string, ctx: Context) {
  const { dir, name, states, single, outputOnly } = await jobDirectory(api, folder, key, ctx);
  if (outputOnly) throw new ShotIntegrityError('outputOnly');
  if (single) return { dir, shots: [name], single, hashes: undefined };
  const { value } = await json(api, dir, 'render-input.json', ctx);
  const shots: string[] = Array.isArray(value?.shots)
    ? value.shots.map((s: { id: string }) => s.id)
    : [];
  if (
    !shots.length ||
    shots.length > 12 ||
    new Set(shots).size !== shots.length ||
    shots.some((s) => typeof s !== 'string' || !id.test(s) || states?.[s]?.state !== 'done')
  )
    throw Error('Expected 1–12 complete shots');
  for (const shot of shots) {
    if (states[shot].source === 'local' && states[shot].videoHash === undefined)
      throw new ShotIntegrityError('missingHash', shot);
  }
  return {
    dir,
    shots,
    single,
    hashes: new Map<string, unknown>(shots.map((s) => [s, states[s].videoHash])),
  };
}
export async function clips(api: Access, folder: string, key: string, ctx: Context) {
  const { dir, shots, single, hashes } = await readJob(api, folder, key, ctx);
  const base = single ? dir : await directory(api, dir, 'shots', ctx);
  let total = 0;
  const result: File[] = [];
  for (const shot of shots) {
    const path = single ? base : await directory(api, base, shot, ctx);
    const file = await readVideo(
      api,
      path,
      'video.mp4',
      ctx,
      Math.min(64 * mib, 256 * mib - total),
      hashes?.get(shot),
      shot,
    );
    total += file.size;
    result.push(file);
  }
  return result;
}

export async function renderedVideo(api: Access, folder: string, key: string, ctx: Context) {
  const { dir, single, finalHash, outputOnly } = await jobDirectory(api, folder, key, ctx);
  if (single) return readVideo(api, dir, 'video.mp4', ctx, 64 * mib, undefined);
  if (typeof finalHash !== 'string' || !/^[a-f0-9]{64}$/.test(finalHash))
    throw new ShotIntegrityError('invalidHash');
  const assembled = !outputOnly && (await json(api, dir, 'render-input.json', ctx)).value?.assembly;
  const base = assembled ? await directory(api, dir, 'assembly', ctx) : dir;
  return readVideo(api, base, 'final_video.mp4', ctx, 256 * mib, finalHash);
}

async function readVideo(
  api: Access,
  path: string,
  name: string,
  ctx: Context,
  limit: number,
  expected: unknown,
  shot?: string,
) {
  const e = await child(api, path, name, ctx);
  if (e?.kind !== 'file' || !Number.isSafeInteger(e.size) || e.size <= 0 || e.size > limit)
    throw new ShotIntegrityError('sizeLimit', shot);
  const { url } = await api.download({ path: e.path, lasts: 'once' }, ctx);
  const response = await fetch(url, { signal: ctx.abortSignal, redirect: 'error' });
  if (!response.ok || !response.body) throw Error('Video unavailable');
  const reader = response.body.getReader();
  const bytes = new Uint8Array(e.size);
  let offset = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length > bytes.length - offset) throw Error('Video changed');
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
  if (offset !== bytes.length) throw Error('Video changed');

  if (expected !== undefined) {
    if (!crypto.subtle) throw new ShotIntegrityError('insecure');
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    ctx.abortSignal?.throwIfAborted();
    const actual = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    if (actual !== expected) throw new ShotIntegrityError('hashMismatch', shot);
  }
  return new File([bytes], shot ?? name, { type: 'video/mp4' });
}
