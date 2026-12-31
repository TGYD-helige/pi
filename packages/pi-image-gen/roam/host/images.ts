import type { Files } from '@earendil-works/pi-roam/v1/files';
import type { PlainAccess } from '@earendil-works/pi-roam/v1/web';

type Access = PlainAccess<typeof Files>;
type Context = Parameters<Access['entry']>[1];
type Row = { name: string; modified: number; size: number; kind: string };
const limit = 12 * 1024 ** 2;
const allowed = /^[\p{L}\p{N}_()-][\p{L}\p{N} ._()-]{0,180}\.(png|jpe?g|webp)$/iu;
const invalid = () => new Error('图片不可用，请刷新后重试');
async function entry(api: Access, folder: string, name: string, ctx: Context) {
  const result = await api.entry({ folder, name }, ctx);
  return result.kind === 'present' ? result.entry : null;
}
async function directory(api: Access, folder: string, ctx: Context, create = false) {
  for (const name of ['.pi', 'images']) {
    let e = await entry(api, folder, name, ctx);
    if (!e && create) {
      const sep = folder.includes('\\') ? '\\' : '/';
      await api.makeFolder({ path: folder.replace(/[\\/]$/, '') + sep + name }, ctx);
      e = await entry(api, folder, name, ctx);
    }
    if (!e && !create) return null;
    if (e?.kind !== 'directory') throw invalid();
    folder = e.path;
  }
  return folder;
}
export async function list(
  api: Access,
  folder: string,
  ctx: Context,
  listing: (path: string) => Promise<{ rows: readonly Row[]; moreAfter: boolean }>,
) {
  const dir = await directory(api, folder, ctx);
  if (!dir) return { items: [], partial: false };
  const { rows, moreAfter } = await listing(dir);
  const images = rows
    .filter((e) => e.kind === 'file' && /\.(png|jpe?g|webp)$/i.test(e.name))
    .sort((a, b) => b.modified - a.modified);
  const items = [];
  let total = 0;
  for (const { name, size, modified } of images) {
    if (!allowed.test(name) || !size || size > limit || total + size > 48 * 1024 ** 2) continue;
    items.push({ name, size, modified });
    total += size;
    if (items.length === 24) break;
  }
  return { items: items.reverse(), partial: moreAfter || items.length !== images.length };
}
export async function verify(
  api: Access,
  folder: string,
  item: Row | Omit<Row, 'kind'>,
  ctx: Context,
) {
  if (!item || typeof item.name !== 'string' || !allowed.test(item.name)) throw invalid();
  const dir = await directory(api, folder, ctx);
  if (!dir) throw invalid();
  const e = await entry(api, dir, item.name, ctx);
  if (
    e?.kind !== 'file' ||
    e.size !== item.size ||
    e.modified !== item.modified ||
    !e.size ||
    e.size > limit
  )
    throw invalid();
  return e;
}
export async function download(api: Access, folder: string, item: Omit<Row, 'kind'>, ctx: Context) {
  const e = await verify(api, folder, item, ctx);
  const { url } = await api.download({ path: e.path, lasts: 'once' }, ctx);
  const response = await fetch(url, { signal: ctx.abortSignal, redirect: 'error' });
  if (!response.ok || !response.body) throw invalid();
  const reader = response.body.getReader(),
    bytes = new Uint8Array(e.size);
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
  if (offset !== bytes.length) throw invalid();
  return new Blob([bytes], {
    type: `image/${e.name.split('.').pop()!.toLowerCase().replace(/^jpg$/, 'jpeg')}`,
  });
}
export async function upload(api: Access, folder: string, file: Blob, ctx: Context) {
  if (
    !(file instanceof Blob) ||
    !file.size ||
    file.size > limit ||
    !/^image\/(png|jpeg|webp)$/.test(file.type)
  )
    throw invalid();
  const dir = await directory(api, folder, ctx, true);
  if (!dir) throw invalid();
  const name = `ref-${crypto.randomUUID()}.${file.type.slice(6)}`;
  const { url } = await api.upload({ folder: dir, name }, ctx);
  const response = await fetch(url, {
    method: 'PUT',
    body: file,
    signal: ctx.abortSignal,
    redirect: 'error',
  });
  if (!response.ok) throw invalid();
  const e = await entry(api, dir, name, ctx);
  if (e?.kind !== 'file' || e.size !== file.size) throw invalid();
  return name;
}
export function creation(stem: string, english = false) {
  if (english)
    return `Use image_generate with outputDir=".pi/images" and filename="${stem}". Image brief: `;
  return `请调用 image_generate 生成图片，使用 outputDir=".pi/images" 和 filename="${stem}"，保存到 .pi/images/。画面要求：`;
}

export function reference(
  name: string,
  action: 'edit' | 'quote' | 'video',
  stem: string,
  digest: string,
  english = false,
) {
  if (!allowed.test(name)) throw invalid();
  const path = JSON.stringify(`.pi/images/${name}`);
  if (action !== 'quote' && !/^[a-f0-9]{64}$/.test(digest)) throw invalid();
  if (english) {
    if (action === 'video')
      return `Check first-frame support with video_capabilities. Confirm duration and cost before calling video_generate with firstFrame=${path} and firstFrameSha256="${digest}". If verification fails, reselect the image. Shot brief: `;
    return action === 'edit'
      ? `Use image=[${path}] and imageSha256="${digest}". If verification fails, reselect the image. ${creation(stem, true)}`
      : `【Reference image ${path}】 `;
  }
  if (action === 'video') {
    return `请用 video_capabilities 确认模型支持首帧，再用 video_generate 将这张图片用作视频首帧，请同时传入 firstFrame=${path} 和 firstFrameSha256="${digest}"，校验失败时请重新选图。生成前请先确认时长和费用。镜头要求：`;
  }
  return action === 'edit'
    ? `以 ${path} 为参考图，使用 image=[${path}] 和 imageSha256="${digest}"，校验失败请重新选图。${creation(stem)}`
    : `【参考图 ${path}】 `;
}
