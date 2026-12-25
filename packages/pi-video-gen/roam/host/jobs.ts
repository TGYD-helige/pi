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
  if (e?.kind !== 'directory') throw Error('找不到任务目录');
  return e.path;
}
export class ShotIntegrityError extends Error {}
class SkipJob extends Error {}
async function json(api: Access, folder: string, name: string, ctx: Context) {
  const e = await child(api, folder, name, ctx);
  if (!e) throw new SkipJob();
  if (e.kind !== 'file' || e.size > mib) throw Error('任务记录不可用');
  const content = await api.read({ path: e.path }, ctx);
  if (content.kind !== 'text') throw Error('任务记录不可用');
  return { value: JSON.parse(content.text), modified: e.modified };
}
async function inspect(api: Access, folder: string, key: string, ctx: Context) {
  const { value: m, modified } = await json(api, folder, 'manifest.json', ctx);
  const single = m?.kind === 'single';
  if (
    m?.state !== 'done' ||
    (single ? key !== `single/${m.jobId}` : m.kind !== 'render') ||
    m.jobId !== key.split('/').at(-1)
  )
    throw new SkipJob();
  return { single, modified, states: m.shots };
}
type Folder = { name: string; kind: string; modified: number };
export async function listJobs(
  api: Access,
  folder: string,
  ctx: Context,
  listing: (path: string) => Promise<{ rows: readonly Folder[]; moreAfter: boolean }>,
) {
  const root = await child(api, folder, '.video-gen', ctx);
  const jobs: { key: string; modified: number; single: boolean }[] = [];
  let partial = false;
  if (!root) return { jobs, partial };
  if (root.kind !== 'directory') throw Error('任务目录不可用');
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
            const { modified, single } = await inspect(api, dir, key, ctx);
            jobs.push({ key, modified, single });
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
export async function readJob(api: Access, folder: string, key: string, ctx: Context) {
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
    throw Error('无效任务');
  let dir = await directory(api, folder, '.video-gen', ctx);
  for (const part of parts) dir = await directory(api, dir, part, ctx);
  const { states, single } = await inspect(api, dir, key, ctx);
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
    throw Error('仅支持包含 1–12 个完整镜头的任务');
  for (const shot of shots) {
    if (states[shot].source === 'local' && states[shot].videoHash === undefined)
      throw new ShotIntegrityError(`镜头 ${shot} 缺少本地视频校验记录，请检查任务文件。`);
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
    const e = await child(api, path, 'video.mp4', ctx);
    if (e?.kind !== 'file' || !e.size || e.size > 64 * mib || total + e.size > 256 * mib)
      throw Error('镜头缺失或超过大小限制');
    total += e.size;
    const { url } = await api.download({ path: e.path, lasts: 'once' }, ctx);
    const response = await fetch(url, { signal: ctx.abortSignal, redirect: 'error' });
    if (!response.ok || !response.body) throw Error('无法读取镜头');
    const reader = response.body.getReader();
    const bytes = new Uint8Array(e.size);
    let offset = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes.set(value, offset);
        offset += value.length;
      }
    } finally {
      await reader.cancel();
    }
    if (offset !== bytes.length) throw Error('镜头文件已变化');
    const expected = hashes?.get(shot);
    if (expected !== undefined) {
      if (!crypto.subtle) throw new ShotIntegrityError('校验镜头需要 HTTPS 或本机连接');
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      ctx.abortSignal?.throwIfAborted();
      const actual = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      if (actual !== expected)
        throw new ShotIntegrityError(`镜头 ${shot} 与渲染记录不符，请恢复原始视频后重试。`);
    }
    result.push(new File([bytes], shot, { type: 'video/mp4' }));
  }
  return result;
}
