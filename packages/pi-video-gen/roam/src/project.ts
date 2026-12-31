import type { Viewport, XYPosition } from '@xyflow/react';
import type { SavedMix } from './Audio';
import { tr, workspace as workspaceKey } from './locale';
import { fps } from './timing';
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
  videoFrames?: Map<string, number>;
};
const samples = import.meta.glob<string>('../assets/*.jpg', {
  eager: true,
  query: '?url',
  import: 'default',
});
export function url(i: number) {
  const src = samples[`../assets/${i}.jpg`];
  if (!src) throw Error(tr('找不到样片素材', 'Sample media missing'));
  return src;
}
const sampleIds = new Map(
  Object.entries(samples).map(([name, src]) => [src, name.split('/').pop()!.slice(0, -4)]),
);
const files = new Map<string, Blob>();
const lengths = new WeakMap<Blob, number>();

export function timeline(shots: Shot[]) {
  let start = 0;
  return shots.map((s) => {
    const url = s.pics[s.take];
    const file = files.get(url);
    const frames = (file && lengths.get(file)) ?? 4 * fps;
    const span = { url, title: s.title, video: isVideo(url), start, frames };
    start += frames;
    return span;
  });
}
export function unknownDuration(src: string) {
  const file = files.get(src);
  return !!file && file.type.startsWith('video/') && !lengths.has(file);
}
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
function checkVideo(src: string, file: Blob, signal?: AbortSignal) {
  return new Promise<void>((ok, fail) => {
    const video = document.createElement('video');
    const timer = setTimeout(() => finish(false), 10000);
    function finish(pass: boolean) {
      signal?.removeEventListener('abort', abort);
      clearTimeout(timer);
      const duration = video.duration;
      video.onloadeddata = video.onerror = null;
      video.removeAttribute('src');
      video.load();
      if (pass && duration > 3600)
        return fail(Error(tr('单段视频最长 1 小时。', 'Clips must be one hour or shorter.')));
      if (pass && Number.isFinite(duration) && duration > 0) {
        lengths.set(file, Math.max(1, Math.round(duration * fps)));
        ok();
      } else
        fail(
          Error(
            tr(
              '浏览器无法解码镜头，请检查视频文件。',
              'This browser cannot decode the clip. Check the video file.',
            ),
          ),
        );
    }
    const abort = () => finish(false);
    signal?.addEventListener('abort', abort, { once: true });
    video.muted = true;
    video.onloadeddata = () => finish(video.videoWidth > 0);
    video.onerror = () => finish(false);
    video.src = src;
  });
}
export async function importFile(f: File) {
  if (!['video/mp4', 'video/webm', 'image/png', 'image/jpeg', 'image/webp'].includes(f.type))
    throw Error(
      tr('请使用 JPG、PNG、WebP、MP4 或 WebM', 'Choose a JPG, PNG, WebP, MP4 or WebM file.'),
    );
  if (
    f.size > 64 * 1024 ** 2 ||
    Array.from(files.values()).reduce((n, b) => n + b.size, f.size) > 256 * 1024 ** 2
  )
    throw Error(
      tr(
        '单个素材限 64 MB，项目画面素材共限 256 MB',
        'Each file can be up to 64 MB. Project visuals can total up to 256 MB.',
      ),
    );
  const src = URL.createObjectURL(f);
  try {
    if (f.type.startsWith('video/')) await checkVideo(src, f);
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
  } catch (error) {
    URL.revokeObjectURL(src);
    if (f.type.startsWith('video/')) throw error;
    throw Error(
      tr(
        '浏览器无法解码此素材，请换用其他格式。',
        'This browser cannot decode the file. Try another format.',
      ),
    );
  }
}
// The session is itself a Roam workspace. Both views share the original draft key.
const workspace = workspaceKey || 'local';
export function jobKey(scope: string, name: string) {
  return name ? JSON.stringify([scope, name]) : '';
}
export async function load(
  name = '',
  scope = '',
  retrieve?: () => Promise<File[]>,
  signal?: AbortSignal,
) {
  const job = jobKey(scope, name);
  const key = job ? [workspace, job] : workspace;
  // A deleted job keeps only its revision under a separate key. Read either
  // record in one transaction so a stale editor never sees revision zero again.
  const deletedKey = [workspace, job, 0];
  const record = job ? IDBKeyRange.bound(key, deletedKey) : key;
  const db = await new Promise<IDBDatabase>((ok, fail) => {
    const r = indexedDB.open('amaster.video-studio', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('projects');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
  let project: Project | undefined;
  let revision = 0;
  try {
    db.onversionchange = () => db.close();
    const stored = await new Promise<Project | { deleted: true; revision: number } | undefined>(
      (ok, fail) => {
        const r = db.transaction('projects').objectStore('projects').get(record);
        r.onsuccess = () => ok(r.result);
        r.onerror = () => fail(r.error);
      },
    );
    revision = stored?.revision ?? 0;
    project = stored && !('deleted' in stored) ? stored : undefined;
    if (!project && job && retrieve) {
      const clips = await retrieve();
      project = {
        revision,
        title: name.split('/').at(-1)!.slice(0, 28),
        brief: '',
        engine: 'HyperFrames',
        positions: {},
        files: new Map(clips.map((f) => [f.name, f])),
        mix: [0, 1, 2].map(() => ({ name: '', level: 100, muted: true, offset: 0 })),
        shots: clips.map((file, id) => ({
          id,
          title: file.name,
          note: '',
          take: 0,
          pics: [file.name],
          sources: [],
        })),
      };
    }
    signal?.throwIfAborted();
    if (project) {
      // Reuse measured lengths on reload. Older drafts have only the media blobs.
      for (const [key, clip] of project.files) {
        if (!clip.type.startsWith('video/')) continue;
        const saved = project.videoFrames?.get(key);
        if (saved && Number.isSafeInteger(saved) && saved > 0 && saved <= 3600 * fps) {
          lengths.set(clip, saved);
          continue;
        }
        signal?.throwIfAborted();
        const src = URL.createObjectURL(clip);
        try {
          await checkVideo(src, clip, signal);
        } catch (error) {
          signal?.throwIfAborted();
          // Keep an old draft editable using its original four-second slot. Fresh jobs must decode.
          if (project !== stored) throw error;
        } finally {
          URL.revokeObjectURL(src);
        }
      }
      signal?.throwIfAborted();
      const urls = new Map(Array.from(project.files, ([old, f]) => [old, addFile(f)]));
      const resolve = (pic: string) => urls.get(pic) ?? url(Number(pic));
      project.shots.forEach((shot, i) => {
        shot.pics = shot.pics.map(resolve);
        shot.sources ??= [i === 0 ? 'brief' : 'ref'];
      });
      for (const ref of project.references ?? []) ref.src = resolve(ref.src);
    }
  } catch (error) {
    db.close();
    throw error;
  }
  // Array keys belong to job drafts. The workspace board has a string key.
  function draftKeys() {
    return new Promise<string[]>((ok, fail) => {
      const range = IDBKeyRange.bound([workspace], [workspace, []], false, true);
      const r = db.transaction('projects').objectStore('projects').getAllKeys(range);
      r.onsuccess = () =>
        ok(
          r.result.flatMap((k) =>
            Array.isArray(k) && k.length === 2 && typeof k[1] === 'string' ? [k[1]] : [],
          ),
        );
      r.onerror = () => fail(r.error);
    });
  }
  async function prepareDelete(target: string) {
    if (!target || target === job)
      throw Error(tr('请先切换到其他任务', 'Switch to another job first.'));
    const draftKey = [workspace, target];
    const expected = await readRevision(draftKey);
    if (!expected)
      throw Error(tr('草稿已被删除，请重新打开任务列表', 'Draft deleted. Reopen the job list.'));
    return () =>
      new Promise<void>((ok, fail) => {
        const tx = db.transaction('projects', 'readwrite');
        const store = tx.objectStore('projects');
        const r = store.get(draftKey);
        tx.oncomplete = () => ok();
        tx.onabort = () =>
          fail(
            Error(
              tr(
                '删除失败，请重新打开任务列表',
                'Could not delete the draft. Reopen the job list.',
              ),
            ),
          );
        r.onsuccess = () => {
          if (r.result?.revision !== expected) {
            fail(Error(tr('草稿已变化，请重新确认删除', 'Draft changed. Confirm deletion again.')));
            tx.abort();
            return;
          }
          store.put({ deleted: true, revision: expected + 1 }, [...draftKey, 0]);
          store.delete(draftKey);
        };
      });
  }
  function readRevision(target: IDBValidKey | IDBKeyRange) {
    return new Promise<number>((ok, fail) => {
      const r = db.transaction('projects').objectStore('projects').get(target);
      r.onsuccess = () => ok(r.result?.revision ?? 0);
      r.onerror = () => fail(r.error);
    });
  }
  function snapshotCheck() {
    const expected = revision;
    return async (): Promise<'current' | 'local' | 'external'> => {
      const stored = await readRevision(record);
      if (stored !== revision) return 'external';
      return revision === expected ? 'current' : 'local';
    };
  }
  function save(data: Omit<Project, 'revision' | 'files'>) {
    const assets = new Map<string, Blob>();
    const videoFrames = new Map<string, number>();
    function encode(p: string) {
      const file = files.get(p);
      if (file) {
        assets.set(p, file);
        const frames = lengths.get(file);
        if (frames) videoFrames.set(p, frames);
        return p;
      }
      const sample = sampleIds.get(p);
      if (sample === undefined)
        throw Error(
          tr(
            '素材已失效，未覆盖原存档。请重新导入素材。',
            'Media unavailable. The saved draft is unchanged. Reimport the media.',
          ),
        );
      return sample;
    }
    const references = data.references?.map((ref) => ({ ...ref, src: encode(ref.src) }));
    const shots = data.shots.map((shot) => ({ ...shot, pics: shot.pics.map(encode) }));
    return new Promise<void>((ok, fail) => {
      let nextRevision: number;
      const tx = db.transaction('projects', 'readwrite'),
        store = tx.objectStore('projects'),
        r = store.get(record);
      tx.onabort = () =>
        fail(
          Error(
            tr(
              '无法写入本地存储，请检查可用空间',
              'Could not save locally. Check available storage.',
            ),
          ),
        );
      tx.oncomplete = () => {
        revision = nextRevision;
        ok();
      };
      r.onsuccess = () => {
        if ((r.result?.revision ?? 0) !== revision) {
          fail(
            Error(
              tr(
                '其他窗口已保存，请重新打开工程后再编辑',
                'Another window saved changes. Reopen the project before editing.',
              ),
            ),
          );
          tx.abort();
          return;
        }
        try {
          nextRevision = (r.result?.revision ?? 0) + 1;
          if (r.result?.deleted) store.delete(deletedKey);
          store.put(
            { ...data, references, revision: nextRevision, shots, videoFrames, files: assets },
            key,
          );
        } catch {
          tx.abort();
        }
      };
    });
  }
  return {
    job,
    jobName: name,
    scope,
    project,
    save,
    snapshotCheck,
    drafts: { draftKeys, prepareDelete },
    close: () => db.close(),
  };
}
