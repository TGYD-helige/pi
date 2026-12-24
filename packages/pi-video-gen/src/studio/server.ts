import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, type Dirent, existsSync, mkdirSync } from 'node:fs';
import {
  lstat,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultTreeAdapter,
  html as parse5Html,
  parse as parseHtml,
  serialize as serializeHtml,
} from 'parse5';
import {
  type ActiveJobs,
  assertSafeId,
  loadRenderJob,
  newJobId,
  type RenderJobManifest,
  saveRenderJob,
  writeJsonAtomic,
} from '../jobs/store.js';
import type { RenderInput } from '../render.js';
import {
  compileCanvasToRenderSpec,
  createStarterCanvas,
  importJobToCanvas,
  importProjectJobToCanvas,
  type StudioCanvasDocument,
  validateCanvasDocument,
} from './schema.js';

export type StudioRunProgress = {
  jobId: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  messages: string[];
  finalVideoPath?: string | undefined;
  error?: string | undefined;
  updatedAt: string;
};

export type StudioDiscoveredProject = {
  kind: 'hyperframes' | 'remotion';
  projectDir: string;
  label: string;
  entryPoint?: string | undefined;
  compositionId?: string | undefined;
};

export type StudioJobSummary = {
  jobId: string;
  state: string;
  shotsTotal: number;
  shotsDone: number;
  shotsAmbiguous: number;
  finalVideoPath?: string | undefined;
  updatedAt?: string | undefined;
};

export type StudioServerOptions = {
  cwd: string;
  outputDir: string;
  activeJobs: ActiveJobs;
  defaultModel: string;
  projectTrusted: boolean;
  port?: number | undefined;
  studioHtmlPath?: string | undefined;
  onExecuteRender?: (opts: {
    renderSpecPath: string;
    onUpdate: (msg: string) => void;
    signal: AbortSignal;
  }) => Promise<{ jobId: string; finalVideoPath: string; shotsDone: number }>;
};

export type StudioServerHandle = {
  url: string;
  port: number;
  token: string;
  close: () => Promise<void>;
};

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const MAX_HYPERFRAMES_HTML_BYTES = 5 * 1024 * 1024;
const MAX_DISCOVERY_DIRS = 500;
const PROJECT_CACHE_TTL_MS = 15_000;
const MAX_TRACKED_RUNS = 50;
const MAX_CONCURRENT_RUNS = 2;

// Strict media-only allowlist for /api/media (blocks .html, .svg, .js, .env, etc. to prevent XSS/file leak)
const MEDIA_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
};

function mediaMimeFor(filePath: string): string | undefined {
  return MEDIA_MIME_TYPES[extname(filePath).toLowerCase()];
}

// Static web assets allowed for contained HyperFrames preview projects (served with sandbox CSP)
const PREVIEW_ASSET_MIME_TYPES: Record<string, string> = {
  ...MEDIA_MIME_TYPES,
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

function previewAssetMimeFor(filePath: string): string | undefined {
  return PREVIEW_ASSET_MIME_TYPES[extname(filePath).toLowerCase()];
}

function loopbackOriginFor(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function defaultStudioHtmlPath(): string {
  const here = fileURLToPath(import.meta.url);
  // dist/studio/server.js -> ../../studio/index.html (or src/studio/server.ts -> ../../studio/index.html)
  return resolve(here, '..', '..', '..', 'studio', 'index.html');
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error('Request body exceeds 2 MB limit.');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON request body.');
  }
}

function tokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf-8');
  const bb = Buffer.from(b, 'utf-8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function isContained(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}${sep}`);
}

async function resolveContainedFile(
  rawPath: string,
  cwd: string,
  allowedRoots: string[],
): Promise<string | null> {
  if (!rawPath || rawPath.includes('\0')) return null;
  const candidate = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
  const real = await realpath(candidate).catch(() => null);
  if (!real) return null;
  if (!allowedRoots.some((root) => isContained(real, root))) return null;
  const st = await stat(real).catch(() => null);
  if (!st?.isFile()) return null;
  return real;
}

function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

async function readFileHead(filePath: string, maxBytes: number): Promise<string> {
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf-8');
  } finally {
    await fh.close();
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  return stat(filePath)
    .then(() => true)
    .catch(() => false);
}

async function readJsonFileAsync<T>(filePath: string): Promise<T | undefined> {
  try {
    const raw = await readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, content, 'utf-8');
  await rename(tmp, filePath);
}

async function discoverEditableProjects(
  cwd: string,
  outputDir: string,
): Promise<StudioDiscoveredProject[]> {
  const results: StudioDiscoveredProject[] = [];
  const visited = new Set<string>();
  const skipNames = new Set(['node_modules', '.git', 'dist', '.next', '.turbo', 'coverage']);

  const checkDir = async (dir: string, depth: number, maxDepth: number): Promise<void> => {
    if (results.length >= 30 || visited.size >= MAX_DISCOVERY_DIRS) return;
    const realDir = await realpath(dir).catch(() => null);
    if (!realDir || visited.has(realDir)) return;
    visited.add(realDir);

    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const names = new Set(entries.map((e) => e.name));
    let pkgRaw = '';
    if (names.has('package.json')) {
      pkgRaw = await readFileHead(join(dir, 'package.json'), 16384).catch(() => '');
    }

    const isRemotion =
      names.has('remotion.config.ts') ||
      names.has('remotion.config.mjs') ||
      names.has('remotion.config.js') ||
      /"remotion"\s*:/.test(pkgRaw);
    if (isRemotion) {
      results.push({
        kind: 'remotion',
        projectDir: dir,
        label: relative(cwd, dir) || dir,
        compositionId: 'Main',
      });
    } else if (names.has('index.html')) {
      const htmlSample = await readFileHead(join(dir, 'index.html'), 8192).catch(() => '');
      if (
        /"hyperframes"\s*:/.test(pkgRaw) ||
        /hyperframes|data-hf|__hf|videoGenAssets/i.test(htmlSample)
      ) {
        results.push({
          kind: 'hyperframes',
          projectDir: dir,
          label: relative(cwd, dir) || dir,
          entryPoint: 'index.html',
        });
      }
    }

    if (depth >= maxDepth) return;
    for (const ent of entries) {
      if (results.length >= 30 || visited.size >= MAX_DISCOVERY_DIRS) break;
      if (!ent.isDirectory()) continue;
      if (skipNames.has(ent.name)) continue;
      if (ent.name.startsWith('.') && ent.name !== '.video-gen') continue;
      await checkDir(join(dir, ent.name), depth + 1, maxDepth);
    }
  };

  if (await fileExists(outputDir)) await checkDir(outputDir, 0, 4);
  await checkDir(cwd, 0, 5);
  return results;
}

async function listRenderJobs(outputDir: string): Promise<StudioJobSummary[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(outputDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const jobs: StudioJobSummary[] = [];

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (ent.name === 'studio' || ent.name === 'single') continue;
    try {
      assertSafeId(ent.name, 'job');
    } catch {
      continue;
    }
    const jobDir = join(outputDir, ent.name);
    let manifest: RenderJobManifest | undefined;
    try {
      manifest = loadRenderJob(jobDir);
    } catch {
      manifest = undefined;
    }
    const specPath = join(jobDir, 'render-input.json');
    const hfSpecPath = join(jobDir, 'hyperframes-input.json');
    const remSpecPath = join(jobDir, 'remotion-input.json');
    const finalMp4 = join(jobDir, 'final_video.mp4');
    const [hasSpec, hasHfSpec, hasRemSpec, hasFinal] = await Promise.all([
      fileExists(specPath),
      fileExists(hfSpecPath),
      fileExists(remSpecPath),
      fileExists(finalMp4),
    ]);

    if (manifest || hasSpec) {
      const shots = Object.values(manifest?.shots ?? {});
      jobs.push({
        jobId: ent.name,
        state: manifest?.state ?? 'draft',
        shotsTotal: shots.length,
        shotsDone: shots.filter((s) => s.state === 'done').length,
        shotsAmbiguous: shots.filter((s) => s.state === 'ambiguous').length,
        finalVideoPath: manifest?.finalVideoPath ?? (hasFinal ? finalMp4 : undefined),
        updatedAt: manifest?.updatedAt,
      });
    } else if (hasHfSpec || hasRemSpec) {
      const isRem = hasRemSpec;
      const pmPath = join(jobDir, isRem ? 'remotion-manifest.json' : 'hyperframes-manifest.json');
      const pm = await readJsonFileAsync<{ finalVideoPath?: string; updatedAt?: string }>(pmPath);
      jobs.push({
        jobId: ent.name,
        state: pm?.finalVideoPath || hasFinal ? 'done' : 'draft',
        shotsTotal: 1,
        shotsDone: pm?.finalVideoPath || hasFinal ? 1 : 0,
        shotsAmbiguous: 0,
        finalVideoPath: pm?.finalVideoPath ?? (hasFinal ? finalMp4 : undefined),
        updatedAt: pm?.updatedAt,
      });
    }
  }

  return jobs.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

async function loadJobBundle(
  outputDir: string,
  jobId: string,
  defaultModel: string,
): Promise<{
  jobId: string;
  manifest?: RenderJobManifest | undefined;
  renderSpec?: RenderInput | undefined;
  canvas: StudioCanvasDocument;
} | null> {
  assertSafeId(jobId, 'job');
  const jobDir = join(outputDir, jobId);
  if (!(await fileExists(jobDir))) return null;
  let manifest: RenderJobManifest | undefined;
  try {
    manifest = loadRenderJob(jobDir);
  } catch {
    manifest = undefined;
  }
  const specPath = join(jobDir, 'render-input.json');
  const renderSpec = await readJsonFileAsync<RenderInput>(specPath);
  if (manifest || renderSpec) {
    const canvas = importJobToCanvas({ jobId, manifest, renderSpec, defaultModel });
    return { jobId, manifest, renderSpec, canvas };
  }

  const hfPath = join(jobDir, 'hyperframes-input.json');
  const remPath = join(jobDir, 'remotion-input.json');
  const [hasHf, hasRem, hasFinal] = await Promise.all([
    fileExists(hfPath),
    fileExists(remPath),
    fileExists(join(jobDir, 'final_video.mp4')),
  ]);
  if (hasHf || hasRem) {
    const kind = hasRem ? 'remotion' : 'hyperframes';
    const rawSpec = await readJsonFileAsync<{
      projectDir?: string;
      entryPoint?: string;
      compositionId?: string;
      durationSec?: number;
      assets?: Record<string, string>;
    }>(kind === 'remotion' ? remPath : hfPath);
    const pmPath = join(jobDir, `${kind}-manifest.json`);
    const pm = await readJsonFileAsync<{ finalVideoPath?: string; updatedAt?: string }>(pmPath);
    const finalMp4 = join(jobDir, 'final_video.mp4');
    const canvas = importProjectJobToCanvas({
      jobId,
      kind,
      projectDir: rawSpec?.projectDir ?? jobDir,
      entryPoint: rawSpec?.entryPoint,
      compositionId: rawSpec?.compositionId,
      durationSec: rawSpec?.durationSec,
      assets: rawSpec?.assets,
      finalVideoPath: pm?.finalVideoPath ?? (hasFinal ? finalMp4 : undefined),
      updatedAt: pm?.updatedAt,
    });
    return { jobId, canvas };
  }
  return null;
}

function streamRangeFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  size: number,
  mime: string,
): void {
  const rangeHeader = req.headers.range;

  if (rangeHeader?.startsWith('bytes=')) {
    const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
    const startStr = match?.[1] ?? '';
    const endStr = match?.[2] ?? '';
    if (!match || (!startStr && !endStr)) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    let start = startStr ? Number.parseInt(startStr, 10) : 0;
    let end = endStr ? Number.parseInt(endStr, 10) : size - 1;
    if (!startStr && endStr) {
      const suffix = Number.parseInt(endStr, 10);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        res.end();
        return;
      }
      start = Math.max(0, size - suffix);
      end = size - 1;
    }
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      start >= size ||
      start > end
    ) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    end = Math.min(end, size - 1);
    res.writeHead(206, {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': String(end - start + 1),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    const stream = createReadStream(filePath, { start, end });
    res.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(size),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  const stream = createReadStream(filePath);
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
}

function isRelativeAssetRef(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('/')) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false;
  return true;
}

function injectHyperframesRuntime(
  htmlSource: string,
  assetsMap: Record<string, string>,
  projectDir?: string,
  entryRelDir?: string,
): string {
  const document = parseHtml(htmlSource);
  const ns = parse5Html.NS.HTML;
  let head: ReturnType<typeof defaultTreeAdapter.createElement> | undefined;
  const assetAttrByTag: Record<string, string> = {
    script: 'src',
    link: 'href',
    img: 'src',
    video: 'src',
    audio: 'src',
    source: 'src',
  };

  const stack: unknown[] = [document];
  while (stack.length > 0) {
    const node = stack.pop() as {
      namespaceURI?: string;
      tagName?: string;
      attrs?: Array<{ name: string; value: string }>;
      childNodes?: unknown[];
    };
    if (node.namespaceURI === ns && node.tagName === 'head' && !head) {
      head = node as ReturnType<typeof defaultTreeAdapter.createElement>;
    }
    if (projectDir && node.namespaceURI === ns && node.tagName && Array.isArray(node.attrs)) {
      const attrName = assetAttrByTag[node.tagName];
      if (attrName) {
        const attr = node.attrs.find((a) => a.name === attrName);
        if (attr && isRelativeAssetRef(attr.value)) {
          const cleanRef = attr.value.split(/[?#]/)[0] ?? '';
          const relTarget =
            entryRelDir && entryRelDir !== '.' ? join(entryRelDir, cleanRef) : cleanRef;
          attr.value = `/api/preview/hyperframes-asset?projectDir=${encodeURIComponent(projectDir)}&file=${encodeURIComponent(relTarget)}`;
        }
      }
    }
    if (Array.isArray(node.childNodes)) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
    }
  }
  if (!head) return htmlSource;

  const safeAssets = JSON.stringify(assetsMap).replace(/</g, '\\u003c');
  const bridgeScript = defaultTreeAdapter.createElement('script', ns, []);
  defaultTreeAdapter.insertText(
    bridgeScript,
    `window.videoGenAssets=${safeAssets};` +
      `window.addEventListener('message',function(ev){` +
      `var d=ev&&ev.data;if(!d||typeof d!=='object')return;` +
      `var hf=window.__hf;if(!hf)return;` +
      `if(d.type==='pi-studio:seek'&&typeof d.timeSec==='number'&&typeof hf.seek==='function'){try{hf.seek(d.timeSec);}catch(_){}}` +
      `if(d.type==='pi-studio:play'&&typeof hf.play==='function'){try{hf.play();}catch(_){}}` +
      `if(d.type==='pi-studio:pause'&&typeof hf.pause==='function'){try{hf.pause();}catch(_){}}` +
      `});`,
  );

  if (head.childNodes.length > 0) {
    defaultTreeAdapter.insertBefore(head, bridgeScript, head.childNodes[0]!);
  } else {
    defaultTreeAdapter.appendChild(head, bridgeScript);
  }

  // Also inject a path-based <base> so nested CSS url(...) and relative JS imports resolve through the contained route
  if (projectDir) {
    const dirToken = Buffer.from(projectDir, 'utf-8').toString('base64url');
    const cleanRel =
      entryRelDir && entryRelDir !== '.'
        ? `${entryRelDir.split(sep).map(encodeURIComponent).join('/')}/`
        : '';
    const baseEl = defaultTreeAdapter.createElement('base', ns, [
      { name: 'href', value: `/api/preview/hyperframes-asset/${dirToken}/${cleanRel}` },
    ]);
    defaultTreeAdapter.insertBefore(head, baseEl, bridgeScript);
  }

  return serializeHtml(document);
}

function buildRemotionPreviewHtml(opts: {
  compositionId: string;
  projectDir: string;
  previewUrl?: string | undefined;
  assetsMap: Record<string, string>;
}): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  if (opts.previewUrl && isLoopbackHttpUrl(opts.previewUrl)) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;background:#090a0d;overflow:hidden;}</style></head><body><iframe src="${esc(opts.previewUrl)}" allow="autoplay"></iframe></body></html>`;
  }

  const assetEntries = Object.entries(opts.assetsMap);
  const firstVideo = assetEntries.find(([, url]) => /\.(mp4|webm|mov)/i.test(url))?.[1];
  const assetListHtml =
    assetEntries.length > 0
      ? assetEntries
          .map(
            ([id, url]) =>
              `<div class="chip"><span>${esc(id)}</span><a href="${esc(url)}" target="_blank" rel="noreferrer">media</a></div>`,
          )
          .join('')
      : '<div class="muted">暂无上游已渲染素材（运行工作流后会自动注入 inputProps.videoGenAssets）</div>';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; width: 100%; height: 100%; background: #090a0d; color: #f5f5f7; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif; overflow: hidden; }
    .wrap { position: relative; width: 100%; height: 100%; display: flex; flex-direction: column; justify-content: space-between; padding: 14px; background: radial-gradient(circle at 80% 10%, rgba(56,189,248,0.14), transparent 55%), #090a0d; }
    .bg-vid { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; opacity: 0.36; pointer-events: none; }
    .top, .bot { position: relative; z-index: 2; }
    .eyebrow { font-size: 10px; letter-spacing: 0.08em; text-transform: uppercase; color: #71717a; font-family: ui-monospace, Menlo, monospace; }
    .title { font-size: 15px; font-weight: 600; margin-top: 4px; letter-spacing: -0.01em; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
    .chip { display: inline-flex; align-items: center; gap: 6px; padding: 3px 8px; border-radius: 999px; background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.12); font-size: 10.5px; font-family: ui-monospace, Menlo, monospace; }
    .chip a { color: #38bdf8; text-decoration: none; }
    .muted { font-size: 11px; color: #a1a1aa; margin-top: 8px; line-height: 1.45; }
    .cmd { font-family: ui-monospace, Menlo, monospace; font-size: 10px; color: #cbd5e1; background: rgba(0,0,0,0.55); border: 1px solid rgba(255,255,255,0.1); padding: 6px 8px; border-radius: 8px; }
  </style>
</head>
<body>
  <div class="wrap">
    ${firstVideo ? `<video id="rv" class="bg-vid" src="${esc(firstVideo)}" muted loop playsinline autoplay></video>` : ''}
    <div class="top">
      <div class="eyebrow">REMOTION COMPOSITION · LIVE BRIDGE</div>
      <div class="title">${esc(opts.compositionId)}</div>
      <div class="chips">${assetListHtml}</div>
    </div>
    <div class="bot">
      <div class="cmd">npx remotion studio · 填入本地预览地址（如 http://127.0.0.1:3000）即可在此节点实时内嵌交互</div>
    </div>
  </div>
  <script>
    window.addEventListener('message', function(ev) {
      var d = ev && ev.data;
      var v = document.getElementById('rv');
      if (!v || !d || typeof d !== 'object') return;
      if (d.type === 'pi-studio:seek' && typeof d.timeSec === 'number') { try { v.currentTime = d.timeSec; } catch (_) {} }
      if (d.type === 'pi-studio:play') { try { v.play(); } catch (_) {} }
      if (d.type === 'pi-studio:pause') { try { v.pause(); } catch (_) {} }
    });
  </script>
</body>
</html>`;
}

export async function startStudioServer(opts: StudioServerOptions): Promise<StudioServerHandle> {
  const token = randomBytes(24).toString('hex');
  const htmlPath = opts.studioHtmlPath ?? defaultStudioHtmlPath();
  if (!existsSync(htmlPath)) {
    throw new Error(`Studio frontend asset not found at ${htmlPath}.`);
  }

  mkdirSync(opts.outputDir, { recursive: true });
  const realCwd = await realpath(opts.cwd);
  const realOutputDir = await realpath(opts.outputDir);
  const allowedRoots = Array.from(new Set([realCwd, realOutputDir]));
  const studioDir = join(opts.outputDir, 'studio');
  const canvasFilePath = join(studioDir, 'workflow.canvas.json');

  const runs = new Map<string, StudioRunProgress>();
  const runControllers = new Set<AbortController>();
  const inFlightRuns = new Set<Promise<void>>();
  const sockets = new Set<Socket>();
  let closing = false;
  let cachedHtml: string | null = null;
  let projectsCache: { items: StudioDiscoveredProject[]; expiresAt: number } | null = null;

  const getDiscoveredProjects = async (): Promise<StudioDiscoveredProject[]> => {
    if (!opts.projectTrusted) return [];
    const now = Date.now();
    if (projectsCache && projectsCache.expiresAt > now) return projectsCache.items;
    const items = await discoverEditableProjects(opts.cwd, opts.outputDir);
    projectsCache = { items, expiresAt: now + PROJECT_CACHE_TTL_MS };
    return items;
  };

  const pruneRuns = (): void => {
    if (runs.size <= MAX_TRACKED_RUNS) return;
    for (const [id, r] of runs) {
      if (runs.size <= MAX_TRACKED_RUNS) break;
      if (r.state !== 'running') runs.delete(id);
    }
  };

  const checkRunAdmission = (
    jobId?: string,
  ): { ok: true } | { ok: false; status: number; error: string } => {
    if (!opts.onExecuteRender) {
      return {
        ok: false,
        status: 501,
        error: 'Render execution is not enabled in this studio session.',
      };
    }
    if (closing) {
      return {
        ok: false,
        status: 503,
        error: 'Studio server is shutting down.',
      };
    }
    if (jobId && runs.get(jobId)?.state === 'running') {
      return {
        ok: false,
        status: 409,
        error: `Job "${jobId}" is already running.`,
      };
    }
    if (runControllers.size >= MAX_CONCURRENT_RUNS) {
      return {
        ok: false,
        status: 429,
        error: `Too many concurrent runs (limit: ${MAX_CONCURRENT_RUNS}). Wait for an active run to finish.`,
      };
    }
    return { ok: true };
  };

  const findUnresolvedPaidShot = (
    doc: StudioCanvasDocument,
    targetNodes: StudioCanvasDocument['nodes'],
  ): string | null => {
    for (const vn of targetNodes) {
      if (vn.type !== 'video') continue;
      const willReuse = Boolean(vn.videoPath && vn.reuseExisting !== false);
      if (willReuse) continue;
      const owningJobId = vn.sourceJobId || doc.jobId;
      const shotId = vn.shotId || vn.id;
      if (!owningJobId || !shotId) continue;
      try {
        assertSafeId(owningJobId, 'job');
        const manifest = loadRenderJob(join(opts.outputDir, owningJobId));
        const existing = manifest?.shots[shotId];
        if (existing?.state === 'ambiguous') {
          return `Shot "${shotId}" in job "${owningJobId}" is ambiguous. Recover (adopt/reset) and resume it before starting a new job.`;
        }
        if (existing?.state === 'submitted' && existing.handle?.taskId) {
          return `Shot "${shotId}" in job "${owningJobId}" already has an active remote task (${existing.handle.taskId}). Resume that job instead of submitting a duplicate paid task.`;
        }
      } catch {
        // ignore missing or non-render jobId
      }
    }
    return null;
  };

  const launchStudioRun = (params: {
    jobId: string;
    renderSpecPath: string;
    initialMessage: string;
  }): { ok: true } | { ok: false; status: number; error: string } => {
    const admission = checkRunAdmission(params.jobId);
    if (!admission.ok) return admission;

    const progress: StudioRunProgress = {
      jobId: params.jobId,
      state: 'running',
      messages: [params.initialMessage],
      updatedAt: new Date().toISOString(),
    };
    runs.set(params.jobId, progress);
    pruneRuns();

    const controller = new AbortController();
    runControllers.add(controller);

    const runPromise = opts.onExecuteRender!({
      renderSpecPath: params.renderSpecPath,
      signal: controller.signal,
      onUpdate: (msg) => {
        progress.messages.push(msg);
        if (progress.messages.length > 80) progress.messages.shift();
        progress.updatedAt = new Date().toISOString();
      },
    })
      .then((result) => {
        progress.state = 'done';
        progress.finalVideoPath = result.finalVideoPath;
        progress.messages.push(`Final video ready: ${result.finalVideoPath}`);
        progress.updatedAt = new Date().toISOString();
      })
      .catch((error: unknown) => {
        progress.state = controller.signal.aborted ? 'cancelled' : 'failed';
        progress.error = error instanceof Error ? error.message : 'Render failed.';
        progress.messages.push(progress.error);
        progress.updatedAt = new Date().toISOString();
      })
      .finally(() => {
        runControllers.delete(controller);
        inFlightRuns.delete(runPromise);
      });

    inFlightRuns.add(runPromise);
    return { ok: true };
  };

  const buildJobAssetsMap = async (jobId: string | null): Promise<Record<string, string>> => {
    if (!jobId) return {};
    try {
      assertSafeId(jobId, 'job');
    } catch {
      return {};
    }
    const jobDir = join(opts.outputDir, jobId);
    const out: Record<string, string> = {};

    let manifest: RenderJobManifest | undefined;
    try {
      manifest = loadRenderJob(jobDir);
    } catch {
      manifest = undefined;
    }
    if (manifest) {
      for (const [shotId, shot] of Object.entries(manifest.shots)) {
        if (shot.videoPath) {
          out[shotId] = `/api/media?path=${encodeURIComponent(shot.videoPath)}`;
        }
      }
    }

    // Also include assets from standalone video_compose specs (hyperframes-input.json / remotion-input.json)
    for (const specName of ['hyperframes-input.json', 'remotion-input.json']) {
      const composeSpec = await readJsonFileAsync<{ assets?: Record<string, string> }>(
        join(jobDir, specName),
      );
      if (composeSpec?.assets && typeof composeSpec.assets === 'object') {
        for (const [key, rawAssetPath] of Object.entries(composeSpec.assets)) {
          if (typeof rawAssetPath !== 'string' || out[key]) continue;
          const safe = await resolveContainedFile(rawAssetPath, opts.cwd, allowedRoots);
          if (safe && mediaMimeFor(safe)) {
            out[key] = `/api/media?path=${encodeURIComponent(safe)}`;
          }
        }
      }
    }

    return out;
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    // 1. Serve Studio HTML shell (with per-session API token injected)
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      try {
        cachedHtml ??= await readFile(htmlPath, 'utf-8');
        const html = cachedHtml;
        const bootScript = `<script>window.__PI_STUDIO_BOOT__=${JSON.stringify({
          token,
          cwdName: opts.cwd.split(/[\\/]/).filter(Boolean).pop() || 'workspace',
          defaultModel: opts.defaultModel,
          projectTrusted: opts.projectTrusted,
          embed: url.searchParams.get('embed') === '1',
        }).replace(/</g, '\\u003c')};</script>`;
        const injected = html.includes('</head>')
          ? html.replace('</head>', `${bootScript}\n</head>`)
          : `${bootScript}\n${html}`;
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(injected);
      } catch {
        sendJson(res, 500, { error: 'Failed to load studio frontend.' });
      }
      return;
    }

    // 2. GET /api/state — jobs list + current canvas document
    if (method === 'GET' && pathname === '/api/state') {
      const [jobs, projects] = await Promise.all([
        listRenderJobs(opts.outputDir),
        getDiscoveredProjects(),
      ]);
      let canvas: StudioCanvasDocument | undefined;
      let canvasError: string | undefined;
      if (await fileExists(canvasFilePath)) {
        try {
          const rawCanvas = JSON.parse(await readFile(canvasFilePath, 'utf-8')) as unknown;
          canvas = validateCanvasDocument(rawCanvas);
        } catch (err) {
          canvasError =
            err instanceof Error
              ? `Saved workflow.canvas.json is malformed: ${err.message}`
              : 'Saved workflow.canvas.json is unreadable or malformed.';
        }
      }
      if (!canvas && jobs.length > 0) {
        const latest = await loadJobBundle(opts.outputDir, jobs[0]!.jobId, opts.defaultModel);
        canvas = latest?.canvas;
      }
      canvas ??= createStarterCanvas(opts.defaultModel);

      sendJson(res, 200, {
        cwd: opts.cwd,
        defaultModel: opts.defaultModel,
        projectTrusted: opts.projectTrusted,
        outputDir: relative(opts.cwd, opts.outputDir) || '.video-gen',
        jobs,
        canvas,
        ...(canvasError ? { canvasError } : {}),
        projects,
      });
      return;
    }

    // 2b. GET /api/projects — auto-discovered HyperFrames & Remotion projects in workspace
    if (method === 'GET' && pathname === '/api/projects') {
      sendJson(res, 200, {
        projects: await getDiscoveredProjects(),
      });
      return;
    }

    // 3. GET /api/jobs/:jobId
    const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
    if (method === 'GET' && jobMatch) {
      const jobId = decodeURIComponent(jobMatch[1]!);
      try {
        const bundle = await loadJobBundle(opts.outputDir, jobId, opts.defaultModel);
        if (!bundle) {
          sendJson(res, 404, { error: `Job "${jobId}" not found.` });
          return;
        }
        sendJson(res, 200, bundle);
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid job id.' });
      }
      return;
    }

    // 4. GET /api/runs/:jobId — live background run progress
    const runMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
    if (method === 'GET' && runMatch) {
      const jobId = decodeURIComponent(runMatch[1]!);
      const progress = runs.get(jobId);
      if (!progress) {
        sendJson(res, 404, { error: `Run "${jobId}" not found.` });
        return;
      }
      sendJson(res, 200, progress);
      return;
    }

    // 5. GET /api/media?path=... (strict containment + media allowlist + HTTP Range 206 streaming)
    if (method === 'GET' && pathname === '/api/media') {
      const rawPath = url.searchParams.get('path') ?? '';
      const safeFile = await resolveContainedFile(rawPath, opts.cwd, allowedRoots);
      if (!safeFile) {
        sendJson(res, 404, { error: 'Media file not found or outside workspace.' });
        return;
      }
      const mime = mediaMimeFor(safeFile);
      if (!mime) {
        sendJson(res, 403, { error: 'Unsupported media file extension.' });
        return;
      }
      const st = await stat(safeFile);
      streamRangeFile(req, res, safeFile, st.size, mime);
      return;
    }

    // 6. GET /api/preview/hyperframes — live HTML preview with window.videoGenAssets injected
    if (method === 'GET' && pathname === '/api/preview/hyperframes') {
      if (!opts.projectTrusted) {
        sendJson(res, 403, { error: 'Live HyperFrames preview requires a trusted project.' });
        return;
      }
      const rawProjectDir = url.searchParams.get('projectDir') ?? '';
      const entry = url.searchParams.get('entry') || 'index.html';
      const jobId = url.searchParams.get('jobId');
      if (!rawProjectDir || isAbsolute(entry) || entry.includes('..')) {
        sendJson(res, 400, { error: 'Invalid HyperFrames projectDir or entry.' });
        return;
      }
      const projReal = await realpath(
        isAbsolute(rawProjectDir) ? rawProjectDir : resolve(opts.cwd, rawProjectDir),
      ).catch(() => null);
      if (!projReal || !allowedRoots.some((root) => isContained(projReal, root))) {
        sendJson(res, 403, { error: 'HyperFrames projectDir must reside inside workspace.' });
        return;
      }
      const entryReal = await realpath(join(projReal, entry)).catch(() => null);
      if (!entryReal || !isContained(entryReal, projReal) || !entryReal.endsWith('.html')) {
        sendJson(res, 404, { error: 'HyperFrames HTML entry not found.' });
        return;
      }
      const st = await lstat(entryReal).catch(() => null);
      if (!st?.isFile() || st.size > MAX_HYPERFRAMES_HTML_BYTES) {
        sendJson(res, 400, { error: 'HyperFrames HTML entry is unreadable or exceeds 5 MB.' });
        return;
      }
      const rawHtml = await readFile(entryReal, 'utf-8');
      const assetsMap = await buildJobAssetsMap(jobId);
      const entryRelDir = relative(projReal, resolve(entryReal, '..'));
      const injectedHtml = injectHyperframesRuntime(rawHtml, assetsMap, projReal, entryRelDir);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "sandbox allow-scripts; default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; img-src 'self' data: blob:; media-src 'self' data: blob:;",
      });
      res.end(injectedHtml);
      return;
    }

    // 6b. GET /api/preview/hyperframes-asset (query or path-based) — contained sibling project assets (JS/CSS/images/fonts)
    if (
      method === 'GET' &&
      (pathname === '/api/preview/hyperframes-asset' ||
        pathname.startsWith('/api/preview/hyperframes-asset/'))
    ) {
      if (!opts.projectTrusted) {
        sendJson(res, 403, { error: 'HyperFrames preview assets require a trusted project.' });
        return;
      }
      let rawProjectDir = url.searchParams.get('projectDir') ?? '';
      let rawFile = url.searchParams.get('file') ?? '';
      if (pathname.startsWith('/api/preview/hyperframes-asset/')) {
        const rest = pathname.slice('/api/preview/hyperframes-asset/'.length);
        const slash = rest.indexOf('/');
        if (slash > 0) {
          try {
            rawProjectDir = Buffer.from(rest.slice(0, slash), 'base64url').toString('utf-8');
            rawFile = rest
              .slice(slash + 1)
              .split('/')
              .map((seg) => decodeURIComponent(seg))
              .join(sep);
          } catch {
            sendJson(res, 400, { error: 'Invalid preview asset path.' });
            return;
          }
        }
      }
      if (!rawProjectDir || !rawFile || isAbsolute(rawFile) || rawFile.includes('\0')) {
        sendJson(res, 400, { error: 'Invalid preview asset parameters.' });
        return;
      }
      const projReal = await realpath(
        isAbsolute(rawProjectDir) ? rawProjectDir : resolve(opts.cwd, rawProjectDir),
      ).catch(() => null);
      if (!projReal || !allowedRoots.some((root) => isContained(projReal, root))) {
        sendJson(res, 403, { error: 'Preview projectDir must reside inside workspace.' });
        return;
      }
      const assetReal = await realpath(join(projReal, rawFile)).catch(() => null);
      if (!assetReal || !isContained(assetReal, projReal)) {
        sendJson(res, 404, { error: 'Preview asset not found.' });
        return;
      }
      const mime = previewAssetMimeFor(assetReal);
      if (!mime) {
        sendJson(res, 403, { error: 'Unsupported preview asset extension.' });
        return;
      }
      const st = await stat(assetReal).catch(() => null);
      if (!st?.isFile()) {
        sendJson(res, 404, { error: 'Preview asset not found.' });
        return;
      }
      res.setHeader('Content-Security-Policy', 'sandbox');
      streamRangeFile(req, res, assetReal, st.size, mime);
      return;
    }

    // 7. GET /api/preview/remotion — live Remotion preview bridge
    if (method === 'GET' && pathname === '/api/preview/remotion') {
      if (!opts.projectTrusted) {
        sendJson(res, 403, { error: 'Live Remotion preview requires a trusted project.' });
        return;
      }
      const rawProjectDir = url.searchParams.get('projectDir') ?? '';
      const compositionId = url.searchParams.get('compositionId') || 'Main';
      const previewUrl = url.searchParams.get('previewUrl') || undefined;
      const jobId = url.searchParams.get('jobId');
      const projReal = rawProjectDir
        ? await realpath(
            isAbsolute(rawProjectDir) ? rawProjectDir : resolve(opts.cwd, rawProjectDir),
          ).catch(() => null)
        : null;
      if (
        rawProjectDir &&
        (!projReal || !allowedRoots.some((root) => isContained(projReal, root)))
      ) {
        sendJson(res, 403, { error: 'Remotion projectDir must reside inside workspace.' });
        return;
      }
      const assetsMap = await buildJobAssetsMap(jobId);
      const html = buildRemotionPreviewHtml({
        compositionId,
        projectDir: projReal ?? opts.cwd,
        previewUrl,
        assetsMap,
      });
      const previewOrigin = loopbackOriginFor(previewUrl);
      const csp = previewOrigin
        ? `default-src 'none'; style-src 'unsafe-inline'; frame-src ${previewOrigin};`
        : "sandbox allow-scripts; default-src 'self' 'unsafe-inline' data: blob:; img-src 'self' data: blob:; media-src 'self' data: blob:;";
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
      });
      res.end(html);
      return;
    }

    // Mutating POST routes require valid per-session X-Studio-Token
    if (method === 'POST') {
      const provided = String(req.headers['x-studio-token'] ?? '');
      if (!tokensEqual(provided, token)) {
        sendJson(res, 403, { error: 'Missing or invalid studio session token.' });
        return;
      }

      // 8b. POST /api/projects/init — create a starter HyperFrames live HTML project in outputDir
      if (pathname === '/api/projects/init') {
        if (!opts.projectTrusted) {
          sendJson(res, 403, { error: 'Creating a preview project requires a trusted project.' });
          return;
        }
        try {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const title =
            typeof body.title === 'string' && body.title.trim()
              ? body.title.trim()
              : 'Pi Video Studio';
          let projDir = join(studioDir, 'hyperframes-live');
          if (await fileExists(join(projDir, 'index.html'))) {
            let suffix = 2;
            while (
              suffix <= 99 &&
              (await fileExists(join(studioDir, `hyperframes-live-${suffix}`, 'index.html')))
            ) {
              suffix += 1;
            }
            projDir =
              suffix <= 99
                ? join(studioDir, `hyperframes-live-${suffix}`)
                : join(studioDir, `hyperframes-live-${randomBytes(3).toString('hex')}`);
          }
          mkdirSync(projDir, { recursive: true });
          const entryPath = join(projDir, 'index.html');
          const safeTitle = title
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
          const starterHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${safeTitle}</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #090a0d; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif; }
    .stage { position: relative; width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; background: radial-gradient(circle at 75% 20%, rgba(245,158,11,0.18), transparent 55%), #090a0d; }
    video.bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; opacity: 0.42; }
    .card { position: relative; z-index: 2; text-align: center; padding: 24px 36px; }
    .bar { width: 96px; height: 2px; background: #f59e0b; margin: 0 auto 18px; transform-origin: center; }
    h1 { margin: 0; font-size: clamp(22px, 4.4vw, 48px); letter-spacing: -0.02em; font-weight: 700; }
    .sub { margin-top: 10px; font-size: 12px; letter-spacing: 0.14em; text-transform: uppercase; color: rgba(248,250,252,0.68); font-family: ui-monospace, Menlo, monospace; }
  </style>
</head>
<body data-hf="1">
  <div class="stage">
    <video id="bgVid" class="bg" muted playsinline loop></video>
    <div class="card">
      <div id="accentBar" class="bar"></div>
      <h1 id="headline">${safeTitle}</h1>
      <div id="tc" class="sub">HYPERFRAMES 60FPS · 00:00.0</div>
    </div>
  </div>
  <script>
    const assets = window.videoGenAssets || {};
    const firstVideo = Object.values(assets).find(u => typeof u === 'string' && u.length > 0);
    const vid = document.getElementById('bgVid');
    if (firstVideo) vid.src = firstVideo;
    let curTime = 0;
    function renderAt(t) {
      curTime = Math.max(0, Number(t) || 0);
      const p = Math.min(1, curTime / 1.2);
      const ease = 1 - Math.pow(1 - p, 3);
      document.getElementById('accentBar').style.transform = 'scaleX(' + (0.2 + 0.8 * ease) + ')';
      document.getElementById('headline').style.transform = 'translateY(' + ((1 - ease) * 14).toFixed(1) + 'px)';
      document.getElementById('headline').style.opacity = String(0.35 + 0.65 * ease);
      document.getElementById('tc').textContent = 'HYPERFRAMES 60FPS · 00:' + curTime.toFixed(1).padStart(4, '0');
      if (vid.src && Number.isFinite(vid.duration) && vid.duration > 0) {
        vid.currentTime = curTime % vid.duration;
      }
    }
    window.__hf = {
      seek(t) { renderAt(t); },
      play() { if (vid.src) vid.play().catch(() => {}); },
      pause() { vid.pause(); }
    };
    renderAt(0.8);
  </script>
</body>
</html>\n`;
          writeJsonAtomic(join(projDir, '.hf-meta.json'), {
            title,
            updatedAt: new Date().toISOString(),
          });
          await writeTextAtomic(entryPath, starterHtml);
          projectsCache = null;
          sendJson(res, 200, {
            ok: true,
            project: {
              kind: 'hyperframes',
              projectDir: projDir,
              label: relative(opts.cwd, projDir) || projDir,
              entryPoint: 'index.html',
            },
          });
        } catch (error) {
          sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Failed to init project.',
          });
        }
        return;
      }

      // 8. POST /api/canvas/save
      if (pathname === '/api/canvas/save') {
        try {
          const body = await readJsonBody(req);
          const doc = validateCanvasDocument(body);
          doc.updatedAt = new Date().toISOString();
          mkdirSync(studioDir, { recursive: true });
          writeJsonAtomic(canvasFilePath, doc);
          sendJson(res, 200, {
            ok: true,
            path: relative(opts.cwd, canvasFilePath),
            updatedAt: doc.updatedAt,
          });
        } catch (error) {
          sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Failed to save canvas.',
          });
        }
        return;
      }

      // 9. POST /api/canvas/compile
      if (pathname === '/api/canvas/compile') {
        try {
          const body = await readJsonBody(req);
          const doc = validateCanvasDocument(body);
          const compiled = compileCanvasToRenderSpec(doc);
          sendJson(res, 200, compiled);
        } catch (error) {
          sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Failed to compile canvas.',
          });
        }
        return;
      }

      // 10. POST /api/jobs/:jobId/recover — adopt or reset an ambiguous shot
      const recoverMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/recover$/);
      if (recoverMatch) {
        const jobId = decodeURIComponent(recoverMatch[1]!);
        try {
          assertSafeId(jobId, 'job');
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const shotId = typeof body.shotId === 'string' ? body.shotId : '';
          const action = typeof body.action === 'string' ? body.action : '';
          const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
          assertSafeId(shotId, 'shot');

          const jobDir = join(opts.outputDir, jobId);
          const release = opts.activeJobs.acquire(jobDir);
          try {
            const manifest = loadRenderJob(jobDir);
            if (!manifest) {
              sendJson(res, 404, { error: `Job "${jobId}" not found.` });
              return;
            }
            const shot = manifest.shots[shotId];
            if (!shot) {
              sendJson(res, 404, { error: `Shot "${shotId}" not found in job "${jobId}".` });
              return;
            }
            if (shot.state !== 'ambiguous') {
              sendJson(res, 400, {
                error: `Shot "${shotId}" is not ambiguous (state: ${shot.state}).`,
              });
              return;
            }
            if (action === 'reset') {
              manifest.shots[shotId] = { state: 'pending', attempt: shot.attempt };
              saveRenderJob(jobDir, manifest);
              sendJson(res, 200, { ok: true, jobId, shotId, state: 'pending' });
              return;
            }
            if (action === 'adopt') {
              if (!taskId) {
                sendJson(res, 400, { error: 'taskId is required for adopt.' });
                return;
              }
              manifest.shots[shotId] = {
                state: 'submitted',
                attempt: shot.attempt,
                handle: {
                  taskId,
                  submittedAt: new Date().toISOString(),
                  requestFingerprint: 'manual-adopt',
                },
                requestFingerprint: 'manual-adopt',
              };
              saveRenderJob(jobDir, manifest);
              sendJson(res, 200, { ok: true, jobId, shotId, state: 'submitted', taskId });
              return;
            }
            sendJson(res, 400, { error: 'Unknown recover action — expected "reset" or "adopt".' });
          } finally {
            release();
          }
        } catch (error) {
          sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Recovery failed.',
          });
        }
        return;
      }

      // 10b. POST /api/jobs/:jobId/resume — resume an existing job's unchanged render-input.json (e.g. after adopt/reset)
      const resumeMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/resume$/);
      if (resumeMatch) {
        if (!opts.onExecuteRender) {
          sendJson(res, 501, { error: 'Render execution is not enabled in this studio session.' });
          return;
        }
        const jobId = decodeURIComponent(resumeMatch[1]!);
        try {
          assertSafeId(jobId, 'job');
          const jobDir = join(opts.outputDir, jobId);
          const renderSpecPath = join(jobDir, 'render-input.json');
          if (!(await fileExists(renderSpecPath))) {
            sendJson(res, 404, { error: `Job "${jobId}" has no render-input.json to resume.` });
            return;
          }
          const launched = launchStudioRun({
            jobId,
            renderSpecPath,
            initialMessage: `Resuming job ${jobId} from saved manifest…`,
          });
          if (!launched.ok) {
            sendJson(res, launched.status, { error: launched.error });
            return;
          }
          sendJson(res, 202, {
            ok: true,
            jobId,
            renderSpecPath: relative(opts.cwd, renderSpecPath),
          });
        } catch (error) {
          sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Failed to resume job.',
          });
        }
        return;
      }

      // 11b. POST /api/jobs/run-shot — generate ONLY the selected target shot without submitting sibling shots
      if (pathname === '/api/jobs/run-shot') {
        const admission = checkRunAdmission();
        if (!admission.ok) {
          sendJson(res, admission.status, { error: admission.error });
          return;
        }
        try {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const nodeId = typeof body.nodeId === 'string' ? body.nodeId : '';
          const doc = validateCanvasDocument(body.canvas);
          const target = doc.nodes.find((n) => n.id === nodeId && n.type === 'video');
          if (!target) {
            sendJson(res, 404, { error: `Video node "${nodeId}" not found.` });
            return;
          }
          const unresolvedErr = findUnresolvedPaidShot(doc, [
            { ...target, reuseExisting: false, videoPath: undefined },
          ]);
          if (unresolvedErr) {
            sendJson(res, 409, { error: unresolvedErr });
            return;
          }
          // Compile ONLY the target shot (plus its non-video upstream inputs) so sibling unfinished shots are never billed
          const keptNodes = doc.nodes
            .filter((n) => n.type !== 'video' || n.id === nodeId)
            .map((n) =>
              n.id === nodeId
                ? { ...n, reuseExisting: false, videoPath: undefined, status: 'pending' as const }
                : n,
            );
          const keptIds = new Set(keptNodes.map((n) => n.id));
          const singleShotDoc: StudioCanvasDocument = {
            ...doc,
            nodes: keptNodes,
            edges: doc.edges.filter((e) => keptIds.has(e.from) && keptIds.has(e.to)),
          };
          const { spec, warnings } = compileCanvasToRenderSpec(singleShotDoc);
          const jobId = newJobId('studio-shot');
          const jobDir = join(opts.outputDir, jobId);
          mkdirSync(jobDir, { recursive: true });
          const renderSpecPath = join(jobDir, 'render-input.json');
          writeJsonAtomic(renderSpecPath, spec);

          const launched = launchStudioRun({
            jobId,
            renderSpecPath,
            initialMessage: `Preparing single-shot run for ${target.shotId || target.id}…`,
          });
          if (!launched.ok) {
            sendJson(res, launched.status, { error: launched.error });
            return;
          }

          sendJson(res, 202, {
            ok: true,
            jobId,
            shotId: target.shotId || target.id,
            renderSpecPath: relative(opts.cwd, renderSpecPath),
            warnings,
          });
        } catch (error) {
          sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Failed to start shot run.',
          });
        }
        return;
      }

      // 11. POST /api/jobs/run — compile canvas into new immutable jobDir & run pi-video-gen
      if (pathname === '/api/jobs/run') {
        const admission = checkRunAdmission();
        if (!admission.ok) {
          sendJson(res, admission.status, { error: admission.error });
          return;
        }
        try {
          const body = await readJsonBody(req);
          const doc = validateCanvasDocument(body);
          const unresolvedErr = findUnresolvedPaidShot(doc, doc.nodes);
          if (unresolvedErr) {
            sendJson(res, 409, { error: unresolvedErr });
            return;
          }
          const { spec, warnings } = compileCanvasToRenderSpec(doc);

          const jobId = newJobId('studio');
          const jobDir = join(opts.outputDir, jobId);
          mkdirSync(jobDir, { recursive: true });
          const renderSpecPath = join(jobDir, 'render-input.json');
          writeJsonAtomic(renderSpecPath, spec);

          const launched = launchStudioRun({
            jobId,
            renderSpecPath,
            initialMessage: 'Prepared render-input.json, starting pi-video-gen…',
          });
          if (!launched.ok) {
            sendJson(res, launched.status, { error: launched.error });
            return;
          }

          // Persist updated canvas pointing to the new jobId ONLY after run admission succeeds
          doc.jobId = jobId;
          doc.updatedAt = new Date().toISOString();
          mkdirSync(studioDir, { recursive: true });
          writeJsonAtomic(canvasFilePath, doc);

          sendJson(res, 202, {
            ok: true,
            jobId,
            renderSpecPath: relative(opts.cwd, renderSpecPath),
            warnings,
          });
        } catch (error) {
          sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Failed to start run.',
          });
        }
        return;
      }
    }

    sendJson(res, 404, { error: 'Not found.' });
  };

  const server: Server = createServer((req, res) => {
    void handler(req, res).catch((error) => {
      console.error(
        `[pi-video-gen] studio request error: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal studio server error.' });
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const listenPort = opts.port ?? 0;
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(listenPort, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${addr.port}/`;

  return {
    url,
    port: addr.port,
    token,
    async close() {
      closing = true;
      for (const ctrl of runControllers) ctrl.abort();
      runControllers.clear();
      if (inFlightRuns.size > 0) {
        await Promise.race([
          Promise.allSettled([...inFlightRuns]),
          new Promise<void>((resolveWait) => setTimeout(resolveWait, 3000)),
        ]);
      }
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}
