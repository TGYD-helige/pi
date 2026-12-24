import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_VIDEO_MODEL_ID,
  loadVideoGenSettings,
  resolveModel,
  resolveOutputDir,
} from '../config.js';
import { VideoGenError } from '../errors.js';
import { resolveFfmpeg } from '../ffmpeg.js';
import { ActiveJobs } from '../jobs/store.js';
import { arkAdapter } from '../providers/ark.js';
import { dashscopeAdapter } from '../providers/dashscope.js';
import { klingAdapter } from '../providers/kling.js';
import { minimaxAdapter } from '../providers/minimax.js';
import { newapiAdapter } from '../providers/newapi.js';
import { openrouterAdapter } from '../providers/openrouter.js';
import { RateLimiter } from '../providers/task.js';
import type { VideoApiStyle, VideoProviderAdapter } from '../types.js';
import { startStudioServer } from './server.js';

const ADAPTERS: Partial<Record<VideoApiStyle, VideoProviderAdapter>> = {
  ark: arkAdapter,
  sand: arkAdapter,
  dashscope: dashscopeAdapter,
  kling: klingAdapter,
  minimax: minimaxAdapter,
  newapi: newapiAdapter,
  openrouter: openrouterAdapter,
};

const args = process.argv.slice(2);
const trustedFlag = args.includes('--trusted') || process.env.PI_STUDIO_TRUSTED === '1';
const positional = args.filter((a) => !a.startsWith('--'));
const cwd = resolve(positional[0] || process.cwd());
let port = 0;
if (positional[1] !== undefined) {
  if (!/^\d+$/.test(positional[1])) {
    process.stderr.write(`Invalid port "${positional[1]}": expected integer 0-65535.\n`);
    process.exit(1);
  }
  const parsedPort = Number(positional[1]);
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    process.stderr.write(`Invalid port "${positional[1]}": expected integer 0-65535.\n`);
    process.exit(1);
  }
  port = parsedPort;
}

const settings = loadVideoGenSettings(cwd, trustedFlag);
const outputDir = resolveOutputDir(settings, cwd);
const activeJobs = new ActiveJobs();
const rateLimiter = new RateLimiter(
  settings.rateLimit?.maxRequestsPerMinute ?? 2,
  settings.rateLimit?.maxRequestsPerDay ?? 20,
);

const handle = await startStudioServer({
  cwd,
  outputDir,
  activeJobs,
  defaultModel: settings.defaultModel ?? DEFAULT_VIDEO_MODEL_ID,
  projectTrusted: trustedFlag,
  port,
  onExecuteRender: async ({ renderSpecPath, onUpdate, signal }) => {
    // Lazy-load render.js (and its native sharp dependency) only when executing a render,
    // avoiding macOS Hardened Runtime Team-ID dlopen failures on Studio startup.
    const { runRender } = await import('../render.js');
    const freshSettings = { ...loadVideoGenSettings(cwd, trustedFlag), outputDir };
    const rawSpec = JSON.parse(readFileSync(renderSpecPath, 'utf-8')) as {
      shots?: Array<{ videoPath?: string }>;
    };
    const needsModel = (rawSpec.shots ?? []).some((s) => !s.videoPath);
    const resolved = needsModel ? (resolveModel(freshSettings) ?? undefined) : undefined;
    const adapter = resolved ? ADAPTERS[resolved.provider.style] : undefined;
    const ffmpeg = await resolveFfmpeg(freshSettings.ffmpegPath, signal);
    if (!ffmpeg.runnable) {
      throw new VideoGenError(
        `ffmpeg is not runnable (source: ${ffmpeg.source}).`,
        'studio: ffmpeg missing',
      );
    }
    return runRender({
      renderSpecPath,
      settings: freshSettings,
      cwd,
      resolved,
      adapter,
      activeJobs,
      rateLimiter,
      ffmpegPath: ffmpeg.path,
      trusted: trustedFlag,
      signal,
      onUpdate,
    });
  },
});

process.stdout.write(
  `${JSON.stringify({ url: handle.url, port: handle.port, token: handle.token, outputDir, projectTrusted: trustedFlag })}\n`,
);

const shutdown = async () => {
  await handle.close().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
