import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { pluginFile } from '@earendil-works/chord/plugins';
import { contribute, defineFacet, untilAborted } from '@earendil-works/pi-roam/v1';
import {
  admitOwner,
  Http,
  type HttpRequest,
  type HttpResponse,
} from '@earendil-works/pi-roam/v1/server';
import { StudioBridge, videoStudioPlugin } from './plugin.ts';

type LiveStudio = {
  proc: ChildProcess;
  origin: string;
  token: string;
  cwd: string;
  outputDir: string;
  projectTrusted: boolean;
  gen: number;
};

const MEDIA_ROUTE = videoStudioPlugin.route('media');
const PREVIEW_ROUTE = videoStudioPlugin.route('preview');
const PREVIEW_ASSET_ROUTE = videoStudioPlugin.route('preview-asset');
const MAX_BUFFER_CHARS = 16 * 1024;
const MAX_READ_CHUNK_BYTES = 4 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;

// Strict media-only allowlist (excludes .svg, .html, .js, .env, etc. to prevent XSS and arbitrary file read)
const MEDIA_MIME_MAP: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

let liveStudio: LiveStudio | null = null;
let spawningChild: ChildProcess | null = null;
let startPromise: Promise<LiveStudio> | null = null;
let spawnGen = 0;

function resolvePiConfigDir(): string {
  if (process.env.PI_CODING_AGENT_DIR?.trim()) return process.env.PI_CODING_AGENT_DIR.trim();
  if (process.env.XDG_CONFIG_HOME?.trim()) return join(process.env.XDG_CONFIG_HOME.trim(), 'pi');
  return join(homedir(), '.config', 'pi');
}

function workspacePrefFile(): string {
  return join(resolvePiConfigDir(), 'video-studio-workspace.json');
}

function resolvePkgRoot(): string {
  return resolve(realpathSync(pluginFile('.')), '..');
}

function isExistingDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readSavedWorkspace(): string | null {
  const prefFile = workspacePrefFile();
  try {
    if (!existsSync(prefFile)) return null;
    const raw = JSON.parse(readFileSync(prefFile, 'utf-8')) as { cwd?: string };
    if (typeof raw.cwd === 'string' && raw.cwd.trim() && isExistingDirectory(raw.cwd)) {
      return raw.cwd;
    }
  } catch {
    // ignore unreadable pref file; do not overwrite until user explicitly saves
  }
  return null;
}

function saveWorkspace(cwd: string): void {
  const prefFile = workspacePrefFile();
  try {
    mkdirSync(dirname(prefFile), { recursive: true });
    let existing: Record<string, unknown> = {};
    if (existsSync(prefFile)) {
      try {
        const parsed = JSON.parse(readFileSync(prefFile, 'utf-8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          existing = parsed as Record<string, unknown>;
        }
      } catch {
        // preserve refusal if existing file is corrupt
        return;
      }
    }
    const next = { ...existing, cwd };
    const tmp = `${prefFile}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmp, prefFile);
  } catch {
    // non-fatal
  }
}

function resolveDefaultWorkspace(pkgRoot: string): { cwd: string; trusted: boolean } {
  const saved = readSavedWorkspace();
  if (saved) return { cwd: saved, trusted: true };
  const parent2 = resolve(pkgRoot, '..', '..');
  if (!pkgRoot.includes('node_modules') && existsSync(parent2)) {
    return { cwd: parent2, trusted: true };
  }
  // Never default to $HOME; use an isolated empty workspace directory until user selects one.
  const fallback = join(resolvePiConfigDir(), 'video-studio-workspace');
  mkdirSync(fallback, { recursive: true });
  return { cwd: fallback, trusted: false };
}

function terminateChild(proc: ChildProcess): Promise<void> {
  return new Promise((resolveExit) => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      resolveExit();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolveExit();
    };
    const killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // already exited
      }
      finish();
    }, 2000);
    proc.once('exit', finish);
    try {
      proc.kill('SIGTERM');
    } catch {
      finish();
    }
  });
}

async function stopLiveStudio(): Promise<void> {
  spawnGen += 1;
  const toStop: ChildProcess[] = [];
  if (spawningChild) {
    toStop.push(spawningChild);
    spawningChild = null;
  }
  if (liveStudio) {
    toStop.push(liveStudio.proc);
    liveStudio = null;
  }
  startPromise = null;
  await Promise.all(toStop.map((p) => terminateChild(p)));
}

function resolveNodeExecutable(): string {
  const candidates = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];
  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return process.execPath;
}

function appendBounded(buf: string, chunk: string): string {
  if (buf.length >= MAX_BUFFER_CHARS) return buf;
  return (buf + chunk).slice(0, MAX_BUFFER_CHARS);
}

async function ensureStudioRunning(overrideCwd?: string): Promise<LiveStudio> {
  if (
    liveStudio &&
    liveStudio.proc.exitCode === null &&
    !liveStudio.proc.killed &&
    (!overrideCwd || liveStudio.cwd === overrideCwd)
  ) {
    return liveStudio;
  }
  if (!overrideCwd && startPromise) return startPromise;

  if (overrideCwd) {
    await stopLiveStudio();
  }

  const pkgRoot = resolvePkgRoot();
  const resolved =
    overrideCwd && existsSync(overrideCwd)
      ? { cwd: overrideCwd, trusted: true }
      : resolveDefaultWorkspace(pkgRoot);
  const { cwd, trusted } = resolved;
  const myGen = ++spawnGen;

  const promise = new Promise<LiveStudio>((resolvePromise, rejectPromise) => {
    const cliPath = join(pkgRoot, 'dist', 'studio', 'cli.js');
    if (!existsSync(cliPath)) {
      rejectPromise(new Error('pi-video-gen dist/studio/cli.js not found. Run pnpm build first.'));
      return;
    }

    const cliArgs = trusted ? [cliPath, cwd, '0', '--trusted'] : [cliPath, cwd, '0'];
    const proc = spawn(resolveNodeExecutable(), cliArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    spawningChild = proc;
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        if (spawningChild === proc) spawningChild = null;
        void terminateChild(proc);
        rejectPromise(new Error('Timed out starting Pi Video Studio.'));
      }
    }, 10000);

    proc.stdout.setEncoding('utf-8');
    proc.stdout.on('data', (chunk: string) => {
      stdoutBuf = appendBounded(stdoutBuf, chunk);
      const nl = stdoutBuf.indexOf('\n');
      if (nl >= 0 && !settled) {
        settled = true;
        clearTimeout(timer);
        if (spawningChild === proc) spawningChild = null;
        if (myGen !== spawnGen) {
          void terminateChild(proc);
          rejectPromise(new Error('Superseded by a newer workspace switch.'));
          return;
        }
        try {
          const info = JSON.parse(stdoutBuf.slice(0, nl)) as {
            url: string;
            token: string;
            outputDir?: string;
            projectTrusted?: boolean;
          };
          const origin = info.url.replace(/\/$/, '');
          const live: LiveStudio = {
            proc,
            origin,
            token: info.token,
            cwd,
            outputDir: info.outputDir || join(cwd, '.video-gen'),
            projectTrusted: Boolean(info.projectTrusted),
            gen: myGen,
          };
          liveStudio = live;
          resolvePromise(live);
        } catch {
          void terminateChild(proc);
          rejectPromise(new Error('Invalid studio startup output.'));
        }
      }
    });

    proc.stderr.setEncoding('utf-8');
    proc.stderr.on('data', (chunk: string) => {
      stderrBuf = appendBounded(stderrBuf, chunk);
    });

    proc.on('error', () => {
      if (spawningChild === proc) spawningChild = null;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectPromise(new Error('Failed to spawn Pi Video Studio child process.'));
      }
    });

    proc.on('exit', (code) => {
      if (spawningChild === proc) spawningChild = null;
      if (liveStudio?.proc === proc) liveStudio = null;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const firstLine = stderrBuf.trim().split('\n')[0]?.slice(0, 200) || '';
        rejectPromise(
          new Error(
            firstLine
              ? `Studio server exited (code ${code}): ${firstLine}`
              : `Studio server exited (code ${code}).`,
          ),
        );
      }
    });
  }).finally(() => {
    if (startPromise === promise) startPromise = null;
  });

  startPromise = promise;
  return promise;
}

function queryParam(req: HttpRequest, key: string): string {
  const val = req.query.get(key);
  return typeof val === 'string' ? val : '';
}

function isContainedInAny(target: string, roots: string[]): boolean {
  return roots.some((root) => target === root || target.startsWith(`${root}${sep}`));
}

async function handleMediaRoute(request: HttpRequest): Promise<HttpResponse> {
  const rawPath = queryParam(request, 'path');
  if (!rawPath || rawPath.includes('\0')) return { kind: 'error', status: 400 };
  const live = await ensureStudioRunning();
  const realCwd = await realpath(live.cwd).catch(() => null);
  const realOut = await realpath(live.outputDir).catch(() => null);
  const roots = [realCwd, realOut].filter((r): r is string => Boolean(r));
  if (roots.length === 0) return { kind: 'error', status: 500 };

  const candidate = isAbsolute(rawPath) ? rawPath : resolve(roots[0]!, rawPath);
  const realFile = await realpath(candidate).catch(() => null);
  if (!realFile || !isContainedInAny(realFile, roots)) {
    return { kind: 'error', status: 404 };
  }
  const mime = MEDIA_MIME_MAP[extname(realFile).toLowerCase()];
  if (!mime) return { kind: 'error', status: 403 };

  const st = await stat(realFile).catch(() => null);
  if (!st?.isFile()) return { kind: 'error', status: 404 };

  return {
    kind: 'bytes',
    mime,
    size: st.size,
    ranges: true,
    inline: true,
    download: basename(realFile),
    read: async (offset: number, length: number) => {
      const capped = Math.max(0, Math.min(length, MAX_READ_CHUNK_BYTES));
      const fh = await open(realFile, 'r');
      try {
        const buf = Buffer.allocUnsafe(capped);
        const { bytesRead } = await fh.read(buf, 0, capped, offset);
        return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
      } finally {
        await fh.close();
      }
    },
  };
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

const PREVIEW_ASSET_MIME_MAP: Record<string, string> = {
  ...MEDIA_MIME_MAP,
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

async function handlePreviewAssetRoute(request: HttpRequest): Promise<HttpResponse> {
  const projectDir = queryParam(request, 'projectDir');
  const file = queryParam(request, 'file');
  if (!projectDir || !file || isAbsolute(file) || file.includes('\0')) {
    return { kind: 'error', status: 400 };
  }
  const live = await ensureStudioRunning();
  if (!live.projectTrusted) return { kind: 'error', status: 403 };
  const realCwd = await realpath(live.cwd).catch(() => null);
  const realOut = await realpath(live.outputDir).catch(() => null);
  const roots = [realCwd, realOut].filter((r): r is string => Boolean(r));
  if (roots.length === 0) return { kind: 'error', status: 500 };

  const projReal = await realpath(
    isAbsolute(projectDir) ? projectDir : resolve(roots[0]!, projectDir),
  ).catch(() => null);
  if (!projReal || !isContainedInAny(projReal, roots)) return { kind: 'error', status: 403 };

  const assetReal = await realpath(join(projReal, file)).catch(() => null);
  if (!assetReal || !isContainedInAny(assetReal, [projReal])) {
    return { kind: 'error', status: 404 };
  }
  const mime = PREVIEW_ASSET_MIME_MAP[extname(assetReal).toLowerCase()];
  if (!mime) return { kind: 'error', status: 403 };

  const st = await stat(assetReal).catch(() => null);
  if (!st?.isFile()) return { kind: 'error', status: 404 };

  return {
    kind: 'bytes',
    mime,
    size: st.size,
    ranges: true,
    inline: true,
    download: basename(assetReal),
    headers: { 'Content-Security-Policy': 'sandbox' },
    read: async (offset: number, length: number) => {
      const capped = Math.max(0, Math.min(length, MAX_READ_CHUNK_BYTES));
      const fh = await open(assetReal, 'r');
      try {
        const buf = Buffer.allocUnsafe(capped);
        const { bytesRead } = await fh.read(buf, 0, capped, offset);
        return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
      } finally {
        await fh.close();
      }
    },
  };
}

async function handlePreviewRoute(request: HttpRequest): Promise<HttpResponse> {
  const kind = queryParam(request, 'kind') === 'remotion' ? 'remotion' : 'hyperframes';
  const projectDir = queryParam(request, 'projectDir');
  const entry = queryParam(request, 'entry') || 'index.html';
  const compositionId = queryParam(request, 'compositionId') || 'Main';
  const previewUrl = queryParam(request, 'previewUrl');
  const jobId = queryParam(request, 'jobId');

  const live = await ensureStudioRunning();
  const qs =
    kind === 'remotion'
      ? `projectDir=${encodeURIComponent(projectDir)}&compositionId=${encodeURIComponent(compositionId)}&previewUrl=${encodeURIComponent(previewUrl)}&jobId=${encodeURIComponent(jobId)}`
      : `projectDir=${encodeURIComponent(projectDir)}&entry=${encodeURIComponent(entry)}&jobId=${encodeURIComponent(jobId)}`;

  const res = await fetch(`${live.origin}/api/preview/${kind}?${qs}`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) return { kind: 'error', status: res.status };
  const rawHtml = await res.text();
  const rewritten = rawHtml
    .split('/api/media?path=')
    .join(`${MEDIA_ROUTE}?path=`)
    .split('/api/preview/hyperframes-asset?')
    .join(`${PREVIEW_ASSET_ROUTE}?`);

  const remotionOrigin = kind === 'remotion' ? loopbackOriginFor(previewUrl) : null;
  const cspBase = remotionOrigin
    ? `default-src 'none'; style-src 'unsafe-inline'; frame-src ${remotionOrigin}`
    : "sandbox allow-scripts; default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; img-src 'self' data: blob:; media-src 'self' data: blob:";
  const framer = (request as { framer?: string }).framer;
  const headers: Record<string, string> = framer
    ? { 'Content-Security-Policy': `${cspBase}; frame-ancestors 'self' ${framer}` }
    : {
        'Content-Security-Policy': `${cspBase}; frame-ancestors 'self'`,
        'X-Frame-Options': 'SAMEORIGIN',
      };
  return {
    kind: 'html',
    body: rewritten,
    headers,
  };
}

export default defineFacet((host) => {
  // Same-origin HTTP streaming routes for <video>, <audio>, <img>, and live HyperFrames/Remotion iframes
  contribute(host, videoStudioPlugin.id('http-routes'), (self) => {
    self.contribute(Http, {
      routes: {
        [`GET ${MEDIA_ROUTE}`]: { handler: (request) => handleMediaRoute(request) },
        [`GET ${PREVIEW_ROUTE}`]: { handler: (request) => handlePreviewRoute(request) },
        [`GET ${PREVIEW_ASSET_ROUTE}`]: { handler: (request) => handlePreviewAssetRoute(request) },
      },
    });
  });

  host.serve(
    StudioBridge,
    (_params, _principal, _admitted, self) => {
      self.onLive((ctx) => untilAborted(ctx).finally(() => void stopLiveStudio()));
      return {
        async getBoot() {
          const live = await ensureStudioRunning();
          return JSON.stringify({
            token: live.token,
            cwd: live.cwd,
            cwdName: basename(live.cwd) || 'workspace',
            defaultModel: 'seedance-2.6',
            projectTrusted: live.projectTrusted,
            gen: live.gen,
            embed: true,
            mediaRoute: MEDIA_ROUTE,
            previewRoute: PREVIEW_ROUTE,
          });
        },
        async setWorkspace({ cwd }) {
          const target = cwd.trim();
          if (!target || !isExistingDirectory(target)) {
            return JSON.stringify({ error: `Workspace directory does not exist: ${target}` });
          }
          const live = await ensureStudioRunning(target);
          saveWorkspace(live.cwd);
          return JSON.stringify({
            ok: true,
            cwd: live.cwd,
            cwdName: basename(live.cwd) || 'workspace',
            projectTrusted: live.projectTrusted,
            gen: live.gen,
          });
        },
        async request({ path, method, body, expectedGen }) {
          const live = await ensureStudioRunning();
          if (expectedGen && String(live.gen) !== expectedGen) {
            return JSON.stringify({
              status: 409,
              body: JSON.stringify({
                error: 'Workspace changed in another tab. Reload to sync before saving or running.',
              }),
            });
          }
          const safePath = path.startsWith('/') ? path : `/${path}`;
          const res = await fetch(`${live.origin}${safePath}`, {
            method: method || 'GET',
            headers: {
              'Content-Type': 'application/json',
              'X-Studio-Token': live.token,
            },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            ...(method === 'POST' ? { body } : {}),
          });
          const text = await res.text();
          return JSON.stringify({ status: res.status, body: text });
        },
      };
    },
    { admit: admitOwner, untraced: true },
  );
});
