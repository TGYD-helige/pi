import type { Viewport, XYPosition } from '@xyflow/react';
import type { SavedMix } from './Audio';
export type Engine = 'HyperFrames' | 'Remotion';
export type Theme = 'light' | 'dark' | 'system';
export type Reference = { id: string; kind: '角色' | '场景' | '道具'; name: string; src: string };
export type Shot = {
  sources?: string[];
  id: number;
  title: string;
  note: string;
  pics: string[];
  take: number;
};
export type View = Viewport & { width: number };
export type Project = {
  references?: Reference[];
  revision: number;
  title: string;
  brief: string;
  engine: Engine;
  shots: Shot[];
  positions: Record<string, XYPosition>;
  view?: View;
  mix?: SavedMix;
  files: Map<string, Blob>;
};
const samples = import.meta.glob<string>('../assets/*.jpg', {
  eager: true,
  query: '?url',
  import: 'default',
});
export function url(i: number) {
  const src = samples[`../assets/${i}.jpg`];
  if (!src) throw Error('找不到样片素材');
  return src;
}
const sampleIds = new Map(
  Object.entries(samples).map(([name, src]) => [src, name.split('/').pop()!.slice(0, -4)]),
);
const files = new Map<string, Blob>();
export function isVideo(src: string) {
  return files.get(src)?.type.startsWith('video/') ?? false;
}
function addFile(f: Blob) {
  const src = URL.createObjectURL(f);
  files.set(src, f);
  return src;
}
export function removeUnused(shots: Shot[], references: Reference[]) {
  const used = new Set(shots.flatMap((s) => s.pics));
  for (const ref of references) used.add(ref.src);
  for (const key of files.keys())
    if (!used.has(key)) {
      URL.revokeObjectURL(key);
      files.delete(key);
    }
}
export async function importFile(f: File) {
  if (!['video/mp4', 'video/webm', 'image/png', 'image/jpeg', 'image/webp'].includes(f.type))
    throw Error('请使用 JPG、PNG、WebP、MP4 或 WebM');
  if (
    f.size > 64 * 1024 ** 2 ||
    Array.from(files.values()).reduce((n, b) => n + b.size, f.size) > 256 * 1024 ** 2
  )
    throw Error('单个素材限 64 MB，项目画面素材共限 256 MB');
  const src = URL.createObjectURL(f);
  try {
    if (f.type.startsWith('video/'))
      await new Promise<void>((ok, fail) => {
        const video = document.createElement('video');
        const timer = setTimeout(() => finish(false), 10000);
        function finish(pass: boolean) {
          clearTimeout(timer);
          video.onloadeddata = video.onerror = null;
          video.removeAttribute('src');
          video.load();
          if (pass) ok();
          else fail();
        }
        video.muted = true;
        video.onloadeddata = () => finish(video.videoWidth > 0);
        video.onerror = () => finish(false);
        video.src = src;
      });
    else {
      const image = new Image();
      const timer = setTimeout(() => image.removeAttribute('src'), 10000);
      try {
        image.src = src;
        await image.decode();
      } finally {
        clearTimeout(timer);
      }
    }
    files.set(src, f);
    return src;
  } catch {
    URL.revokeObjectURL(src);
    throw Error('浏览器无法解码此素材，请换用其他格式。');
  }
}
// The session is itself a Roam workspace. Both views share the original draft key.
const key = location.hash.slice(1).replace(/&pane$/, '') || 'local';
export async function load() {
  const db = await new Promise<IDBDatabase>((ok, fail) => {
    const r = indexedDB.open('amaster.video-studio', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('projects');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
  const project = await new Promise<Project | undefined>((ok, fail) => {
    const r = db.transaction('projects').objectStore('projects').get(key);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
  if (project) {
    const urls = new Map(Array.from(project.files, ([old, f]) => [old, addFile(f)]));
    const resolve = (pic: string) => urls.get(pic) ?? url(Number(pic));
    project.shots.forEach((shot, i) => {
      shot.pics = shot.pics.map(resolve);
      shot.sources ??= [i === 0 ? 'brief' : 'ref'];
    });
    for (const ref of project.references ?? []) ref.src = resolve(ref.src);
  }
  let revision = project?.revision ?? 0;
  function snapshotCheck() {
    const expected = revision;
    return async (): Promise<'current' | 'local' | 'external'> => {
      const stored = await new Promise<number>((ok, fail) => {
        const r = db.transaction('projects').objectStore('projects').get(key);
        r.onsuccess = () => ok(r.result?.revision ?? 0);
        r.onerror = () => fail(r.error);
      });
      if (stored !== revision) return 'external';
      return revision === expected ? 'current' : 'local';
    };
  }
  function save(data: Omit<Project, 'revision' | 'files'>) {
    const assets = new Map<string, Blob>();
    function encode(p: string) {
      const file = files.get(p);
      if (file) {
        assets.set(p, file);
        return p;
      }
      const sample = sampleIds.get(p);
      if (sample === undefined) throw Error('素材已失效，未覆盖原存档。请重新导入素材。');
      return sample;
    }
    const references = data.references?.map((ref) => ({ ...ref, src: encode(ref.src) }));
    const shots = data.shots.map((shot) => ({ ...shot, pics: shot.pics.map(encode) }));
    return new Promise<void>((ok, fail) => {
      const tx = db.transaction('projects', 'readwrite'),
        store = tx.objectStore('projects'),
        r = store.get(key);
      tx.onabort = () => fail(Error('无法写入本地存储，请检查可用空间'));
      tx.oncomplete = () => {
        revision++;
        ok();
      };
      r.onsuccess = () => {
        if ((r.result?.revision ?? 0) !== revision) {
          fail(Error('其他窗口已保存，请重新打开工程后再编辑'));
          tx.abort();
          return;
        }
        try {
          store.put({ ...data, references, revision: revision + 1, shots, files: assets }, key);
        } catch {
          tx.abort();
        }
      };
    });
  }
  return { project, save, snapshotCheck };
}
