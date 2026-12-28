import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { boundStructuredContent, classifyError, extractErrorCause } from '@amaster.ai/pi-shared';
import { isProjectTrusted, resolveHome } from '@amaster.ai/pi-shared/settings';
import {
  type ExtensionAPI,
  type ExtensionContext,
  truncateHead,
} from '@earendil-works/pi-coding-agent';
import { runCompose } from './compose.js';
import {
  DEFAULT_VIDEO_MODEL_ID,
  listModelRegistry,
  loadVideoGenSettings,
  resolveModel,
  resolveOutputDir,
} from './config.js';
import {
  errorMessageForUser,
  missingKeyError,
  providerLabel,
  RemoteTaskFailedError,
  RemoteTaskNotFoundError,
  redactUrl,
  toLogSummary,
} from './errors.js';
import {
  NATIVE_TEXT_FILTERS,
  probeFfmpegFeatures,
  resolveFfmpeg,
  resolveFfprobe,
  resolveGplFfmpeg,
} from './ffmpeg.js';
import { type FrameFormat, readApprovedFrame, writeFrameSnapshot } from './frame-input.js';
import { acquireSubmission, cancelTask, collectTask, submitTask } from './jobs/remote-task.js';
import { recoveryPathParts, renderRecoveryPath } from './jobs/spec.js';
import {
  ActiveJobs,
  adoptSingleTask,
  assertSafeId,
  ensureSingleJobDir,
  loadComposeJob,
  loadRenderJob,
  loadSingleJob,
  loadTimelineJob,
  manifestPathFor,
  matchesSingleInput,
  newJobId,
  pathIsMissing,
  resolveJobDirInsideOutput,
  type SingleJobManifest,
  saveRenderJob,
  saveSingleJob,
  singleJobDir,
  writeJsonAtomic,
} from './jobs/store.js';
import { runProject } from './project-render.js';
import { assemblePrompt, validateFilmPrompt, validateShotPrompt } from './prompt.js';
import { PROVIDERS } from './registry.js';
import { readRenderInput, runRender } from './render.js';
import {
  isTaskId,
  normalizeReferenceAssets,
  referenceAssetPreflightError,
  supportsReferenceAssets,
} from './request.js';
import { CancelledError, cachedClipBytes, RateLimiter, type SubmissionLimiter } from './task.js';
import { hasCjkFont } from './text-layer.js';
import { runTimeline } from './timeline-render.js';
import type {
  FilmPrompt,
  GenerateVideoParams,
  ReferenceAsset,
  RemoteTaskHandle,
  ResolvedProvider,
  ShotPrompt,
  VideoGenSettings,
  VideoProviderAdapter,
} from './types.js';

type TextResult = {
  isError?: true;
  content: { type: 'text'; text: string }[];
  details: Record<string, unknown>;
  structuredContent: ReturnType<typeof boundStructuredContent>;
};

function okResult(text: string, details: Record<string, unknown> = {}): TextResult {
  const data = boundStructuredContent({
    ...(details.jobId ? { state: 'done', qcStatus: 'not_performed' } : {}),
    ...details,
  });
  return {
    content: [{ type: 'text', text: boundToolText(text) }],
    details: boundDetails(details),
    structuredContent: data,
    ...('error' in data ? { isError: true } : {}),
  };
}

export function errorDetails(
  error: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const cause = extractErrorCause(error);
  return {
    ...classifyError(error),
    ...(cause ? { cause } : {}),
    ...extra,
  };
}

export function errResult(text: string, details: Record<string, unknown> = {}): TextResult {
  const cause =
    typeof details.cause === 'string' && details.cause.trim() ? details.cause.trim() : undefined;
  const renderedText = cause && !text.includes(cause) ? `${text}\nCause: ${cause}` : text;
  const data = boundStructuredContent({
    ...details,
    error: truncateHead(text, { maxBytes: 2048, maxLines: 100 }).content,
  });
  return {
    isError: true,
    content: [{ type: 'text', text: boundToolText(renderedText) }],
    details: boundDetails(details),
    structuredContent: data,
  };
}

function boundToolText(text: string): string {
  const result = truncateHead(text, { maxBytes: 16 * 1024, maxLines: 800 });
  return result.truncated ? `${result.content}\n\n[pi-video-gen output truncated]` : result.content;
}

function boundDetails(details: Record<string, unknown>): Record<string, unknown> {
  try {
    if (Buffer.byteLength(JSON.stringify(details)) <= 2048) return details;
    if (typeof details.cause === 'string') {
      const { cause, ...rest } = details;
      const restBytes = Buffer.byteLength(JSON.stringify(rest));
      if (restBytes <= 2048) {
        const remaining = 2048 - restBytes - 32;
        if (remaining > 32) {
          const trimmed = truncateHead(cause, { maxBytes: remaining, maxLines: 20 }).content;
          const candidate = { ...rest, cause: trimmed };
          if (Buffer.byteLength(JSON.stringify(candidate)) <= 2048) return candidate;
        }
        return rest;
      }
    }
    return { truncated: true };
  } catch {
    return { truncated: true };
  }
}

/**
 * Parse `--key value` / `--key "quoted value"` flags for `/video-gen generate`.
 * Quoted values may escape their delimiter quote (and backslash) with `\`.
 */
function parseGenerateFlags(text: string): { flags: Record<string, string> } | { error: string } {
  const flags: Record<string, string> = {};
  const re = /--([a-z][a-z0-9-]*)\s+("((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+))/g;
  let covered = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const gap = text.slice(covered, m.index).trim();
    if (gap !== '') {
      return { error: `Unrecognized text "${gap}" — use --key "value" flags.` };
    }
    const quoted = m[3] ?? m[4];
    const bare = m[5];
    // A bare value starting with a quote char means an unterminated quote — the
    // quoted alternative needed a closer, so `--visuals "wide` must not slide
    // through as the literal value `"wide` into a paid request.
    if (bare !== undefined && (bare.startsWith('"') || bare.startsWith("'"))) {
      return {
        error: `Unterminated quoted value for --${m[1]} (${bare}…). Close the quote, or escape it as \\${bare[0]}.`,
      };
    }
    flags[m[1]!] = quoted !== undefined ? quoted.replace(/\\(["'\\])/g, '$1') : (bare ?? '');
    covered = m.index + m[0].length;
  }
  const tail = text.slice(covered).trim();
  if (tail !== '') {
    return { error: `Unrecognized text "${tail}" — use --key "value" flags.` };
  }
  return { flags };
}

function missingJobMessage(jobId: string): string {
  return `No resumable job found with id "${jobId}". The manifest is missing or has no task handle. Verify the original working folder, outputDir, model and provider account before retrying. Do not resubmit a potentially paid task.`;
}

function adoptionHint(jobId: string): string {
  return `If the provider console confirms the task for this request, run /video-gen recover ${jobId} adopt <taskId> and resume with the same jobId. Do not resubmit.`;
}

/** Tool-facing params (LLM names) — mapped explicitly to the internal shape. */
export type GenerateToolParams = FilmPrompt & {
  /** Required for a fresh generation; unused on resume (jobId). */
  prompt?: ShotPrompt | undefined;
  firstFrame?: string | undefined;
  firstFrameSha256?: string | undefined;
  lastFrame?: string | undefined;
  referenceImages?: string[] | undefined;
  referenceAssets?: ReferenceAsset[] | undefined;
  durationSec?: number | undefined;
  aspectRatio?: string | undefined;
  jobId?: string | undefined;
};

type VideoContext = Pick<ExtensionContext, 'cwd' | 'isProjectTrusted'> & {
  requireWorkspaceMedia?: boolean;
};

export function createVideoRuntime(
  recordJob?: (job: Record<string, unknown>) => void,
  Limiter: new (minute?: number, day?: number) => SubmissionLimiter = RateLimiter,
) {
  const activeJobs = new ActiveJobs(resolveHome());
  let settings: VideoGenSettings = {};
  let rateLimiter = new Limiter();

  const reloadSettings = (ctx: VideoContext) => {
    settings = loadVideoGenSettings(ctx.cwd, isProjectTrusted(ctx));
    rateLimiter = new Limiter(
      settings.rateLimit?.maxRequestsPerMinute,
      settings.rateLimit?.maxRequestsPerDay,
    );
  };

  const sha256hex = (content: Buffer): string => createHash('sha256').update(content).digest('hex');

  const changedFrame = new Error(
    'The selected first frame changed. No video request was sent. Refresh Image Studio and select the frame again.',
  );
  /**
   * Freeze a frame into the job directory with an exclusive-create copy and
   * record its content hash — a paid task must be provably tied to the exact
   * image BYTES submitted, not just a path (decision 19②⑤⑧).
   */
  const snapshotFrame = async (
    jobDir: string,
    sourcePath: string,
    label: string,
    cwd: string,
    formats: readonly FrameFormat[],
    signal?: AbortSignal,
    expected?: string,
  ): Promise<{ rel: string; hash: string }> => {
    const bytes = await readApprovedFrame(sourcePath, cwd, formats, signal);
    if (expected && sha256hex(bytes) !== expected) throw changedFrame;
    const ext = extname(sourcePath) || '.png';
    const rel = join('assets', `${label}${ext}`);
    const dest = join(jobDir, rel);
    mkdirSync(join(jobDir, 'assets'), { recursive: true });
    const hash = sha256hex(await writeFrameSnapshot(dest, bytes, signal));
    if (expected && hash !== expected) throw changedFrame;
    return { rel, hash };
  };

  /** Shared single-clip flow for the tool's execute() and `/video-gen generate`. */
  const runGenerate = async (
    toolParams: GenerateToolParams,
    ctx: VideoContext,
    signal?: AbortSignal,
    onUpdate?: (partial: TextResult) => void,
  ): Promise<TextResult> => {
    const resolved = resolveModel(settings);
    if (!resolved) {
      return errResult(
        `Cannot resolve model "${settings.defaultModel ?? DEFAULT_VIDEO_MODEL_ID}" against the built-in registry. Run /video-gen models to see available ids and aliases, or fix "pi-video-gen.defaultModel" in settings.`,
      );
    }
    const caps = resolved.entry.capabilities;
    const { adapter, imageFormats } = PROVIDERS[resolved.provider.style];
    if (!adapter) {
      return errResult(
        `Provider adapter "${resolved.provider.style}" is unavailable in this build. Run /video-gen models or reinstall pi-video-gen.`,
      );
    }
    if (!resolved.provider.apiKey) {
      return errResult(
        missingKeyError(resolved.provider.style, resolved.provider.apiKeyPath).message,
      );
    }
    // Trim-normalized once — validation, capability checks and the submit
    // mapping must all agree on whether a frame is present.
    const firstFrame = toolParams.firstFrame?.trim();
    const expectedHash = toolParams.firstFrameSha256;
    if (expectedHash !== undefined && (!firstFrame || !/^[0-9a-f]{64}$/i.test(expectedHash))) {
      return errResult(
        'No video request was sent. Provide firstFrame and its 64-character SHA-256 digest from Image Studio.',
      );
    }
    const lastFrame = toolParams.lastFrame?.trim();
    let referenceAssets: ReferenceAsset[] = [];
    try {
      referenceAssets = normalizeReferenceAssets(toolParams.referenceAssets);
    } catch (error) {
      return errResult(errorMessageForUser(error), errorDetails(error));
    }
    // Structured prompt validation happens only on fresh submits — the resume
    // path (jobId) re-polls a frozen request and never re-reads the prompt.
    if (!toolParams.jobId) {
      const promptError =
        validateFilmPrompt(toolParams, 'video_generate') ??
        validateShotPrompt(
          toolParams,
          toolParams.prompt,
          { hasFirstFrame: !!firstFrame },
          'prompt',
        );
      if (promptError) {
        return errResult(promptError);
      }
    }
    if (lastFrame && !caps.supportsFirstLastFrame) {
      return errResult(
        `The active model (${resolved.entry.id}) does not support last-frame interpolation. Remove lastFrame, or switch models (/video-gen models).`,
      );
    }
    if (
      toolParams.durationSec != null &&
      (!Number.isInteger(toolParams.durationSec) ||
        toolParams.durationSec < caps.durations[0] ||
        toolParams.durationSec > caps.durations[1])
    ) {
      if (!Number.isInteger(toolParams.durationSec)) {
        return errResult(
          `durationSec must be a whole number of seconds (${caps.durations[0]}-${caps.durations[1]} for ${resolved.entry.id}) — got ${toolParams.durationSec}.`,
        );
      }
      return errResult(
        `durationSec must be ${caps.durations[0]}-${caps.durations[1]}s for ${resolved.entry.id} (got ${toolParams.durationSec}).`,
      );
    }
    if (
      !toolParams.jobId &&
      toolParams.durationSec != null &&
      caps.durationValues &&
      !caps.durationValues.includes(toolParams.durationSec)
    ) {
      return errResult(
        `durationSec must be one of ${caps.durationValues.join(', ')}s for ${resolved.entry.id}.`,
      );
    }
    // Reject empty-string ratio before the truthy capability check — "" would
    // skip the check yet survive `??` into the fingerprint and paid request.
    if (toolParams.aspectRatio !== undefined && toolParams.aspectRatio.trim() === '') {
      return errResult('aspectRatio must be a non-empty string when passed (e.g. "16:9").');
    }
    if (toolParams.aspectRatio && !caps.aspectRatios.includes(toolParams.aspectRatio)) {
      return errResult(
        `aspectRatio must be one of ${caps.aspectRatios.join(', ')} for ${resolved.entry.id} (got ${toolParams.aspectRatio}).`,
      );
    }
    const referenceError = referenceAssetPreflightError({
      providerStyle: resolved.provider.style,
      modelId: resolved.entry.id,
      capabilities: caps,
      referenceAssets,
      hasFirstFrame: Boolean(firstFrame),
      hasLastFrame: Boolean(lastFrame),
      hasGeneralImageReferences: Boolean(toolParams.referenceImages?.length),
      localImageReferences:
        (firstFrame ? 1 : 0) + (lastFrame ? 1 : 0) + (toolParams.referenceImages?.length ?? 0),
    });
    if (referenceError) return errResult(referenceError);

    const outputDir = resolveOutputDir(settings, ctx.cwd);

    const resumeJob = async (jobId: string, jobDir: string) => {
      const manifest = loadSingleJob(outputDir, jobId);
      const recovery = {
        jobId,
        state: manifest?.state,
        taskId: manifest?.handle?.taskId,
      };
      if (manifest?.state === 'ambiguous') {
        return errResult(
          `Job "${jobId}" has an ambiguous submit — a paid task MAY exist. ${adoptionHint(jobId)}`,
          recovery,
        );
      }
      // Absolute paths in old manifests can still point at the workspace we copied from.
      if (manifest?.state === 'done') {
        const videoPath = join(jobDir, 'video.mp4');
        try {
          const bytes = await cachedClipBytes(videoPath);
          if (bytes)
            return okResult(`Video clip already rendered: ${videoPath}. Job id: ${jobId}.`, {
              jobId,
              videoPath,
              bytes,
              taskId: manifest.handle?.taskId,
            });
        } catch (error) {
          return errResult(errorMessageForUser(error), errorDetails(error, recovery));
        }
      }
      if (manifest?.state === 'failed') {
        return errResult(
          `Job ${jobId} already failed permanently (its manifest records the reason). Start a fresh generation instead of resuming.`,
          recovery,
        );
      }
      if (!manifest?.handle) {
        return errResult(missingJobMessage(jobId), recovery);
      }
      if (
        !manifest.requestFingerprint ||
        manifest.handle.requestFingerprint !== manifest.requestFingerprint
      ) {
        return errResult(
          `Job ${jobId} has a task handle that does not match its frozen request fingerprint. Refusing to poll it; inspect or discard the manifest.`,
          recovery,
        );
      }
      // Frozen task identity, fail-CLOSED: a manifest without identity
      // fields predates the freeze and cannot be resumed safely (settings may
      // have changed since) — no silent fallback to the current endpoint.
      if (!manifest.modelId || !manifest.providerStyle || !manifest.providerBaseUrl) {
        return errResult(
          `Job ${jobId} was created before task-identity freezing and cannot be resumed safely. Start a new job (or delete .video-gen/single/${jobId} under your video-gen output directory to clear it).`,
          recovery,
        );
      }
      // Settings must still point at the same endpoint — polling the old task
      // id against a reconfigured provider hits the wrong URL.
      if (
        manifest.modelId !== resolved.remoteId ||
        manifest.providerStyle !== resolved.provider.style ||
        manifest.providerBaseUrl !== resolved.provider.baseUrl
      ) {
        return errResult(
          `Job ${jobId} was created with model "${manifest.modelId ?? resolved.remoteId}" on ${manifest.providerStyle ?? resolved.provider.style} (${manifest.providerBaseUrl ? redactUrl(manifest.providerBaseUrl) : 'default endpoint'}), but current settings resolve to "${resolved.remoteId}" on ${resolved.provider.style} (${redactUrl(resolved.provider.baseUrl)}). Restore the previous settings to resume it, or start a new job.`,
          recovery,
        );
      }
      if (!matchesSingleInput(jobDir, manifest)) {
        return errResult(
          `Job ${jobId} no longer matches its frozen input snapshot. Refusing to poll a task whose request identity cannot be verified.`,
          recovery,
        );
      }
      // Frozen frame verification: resume only if the snapshots are intact.
      if (manifest.frameHashes) {
        for (const [rel, expected] of Object.entries(manifest.frameHashes)) {
          const snapPath = join(jobDir, rel);
          let actual: string | undefined;
          try {
            actual = sha256hex(await readFile(snapPath, { signal }));
          } catch {
            if (signal?.aborted) throw new CancelledError();
            actual = undefined;
          }
          if (actual !== expected) {
            return errResult(
              `Frame snapshot ${rel} changed or is missing — the frozen input is no longer trustworthy. Start a new job.`,
              recovery,
            );
          }
        }
      }

      return finishJob(manifest, resolved.provider, adapter, outputDir, signal, onUpdate);
    };

    if (toolParams.jobId) {
      const dir = singleJobDir(outputDir, toolParams.jobId);
      if (await pathIsMissing(dir)) {
        return errResult(missingJobMessage(toolParams.jobId), {
          jobId: toolParams.jobId,
        });
      }
      // Share the adoption lock from the manifest read through frame verification and collection.
      const jobDir = resolveJobDirInsideOutput(outputDir, dir);
      const release = activeJobs.acquire(jobDir);
      try {
        return await resumeJob(toolParams.jobId, jobDir);
      } finally {
        release();
      }
    }

    const jobId = newJobId('gen');
    const jobDir = ensureSingleJobDir(outputDir, jobId);
    // Map tool params → internal params, applying model defaults. (A raw cast
    // here silently DROPPED firstFrame/lastFrame and defaulted resolution,
    // duration, ratio and audio — turning paid requests into silent t2v.)
    const params: GenerateVideoParams = {
      // prompt is present here: fresh submits were validated above, and the
      // resume branch (jobId) has already returned.
      prompt: assemblePrompt(toolParams, toolParams.prompt!),
      firstFramePath: firstFrame ? resolve(ctx.cwd, firstFrame) : undefined,
      lastFramePath: lastFrame ? resolve(ctx.cwd, lastFrame) : undefined,
      referenceImagePaths: toolParams.referenceImages?.map((p) => resolve(ctx.cwd, p)),
      referenceAssets,
      durationSec: toolParams.durationSec ?? resolved.entry.defaultDurationSec,
      aspectRatio: toolParams.aspectRatio ?? resolved.entry.defaultAspectRatio,
      resolution: resolved.entry.defaultResolution,
      generateAudio: caps.nativeAudio,
    };
    params.requestId = jobId;
    const release = activeJobs.acquire(jobDir);
    try {
      // Freeze every frame input into the job BEFORE the paid submit — the
      // task must be tied to exact image BYTES, not a mutable path.
      const frameHashes: Record<string, string> = {};
      const freeze = async (path: string, label: string, expected?: string) => {
        const snap = await snapshotFrame(
          jobDir,
          path,
          label,
          ctx.cwd,
          imageFormats,
          signal,
          expected,
        );
        frameHashes[snap.rel] = snap.hash;
        return join(jobDir, snap.rel);
      };
      try {
        if (params.firstFramePath)
          params.firstFramePath = await freeze(
            params.firstFramePath,
            'first_frame',
            expectedHash?.toLowerCase(),
          );
        if (params.lastFramePath)
          params.lastFramePath = await freeze(params.lastFramePath, 'last_frame');
        if (params.referenceImagePaths?.length) {
          const frozenRefs: string[] = [];
          for (const [i, path] of params.referenceImagePaths.entries()) {
            frozenRefs.push(await freeze(path, `ref_${i}`));
          }
          params.referenceImagePaths = frozenRefs;
        }
      } catch (error) {
        if (signal?.aborted) throw new CancelledError();
        if (error === changedFrame) return errResult(changedFrame.message);
        return errResult(
          `No video request was sent. A reference frame is unreadable or unsupported. Use a ${imageFormats.join('/')} image inside the session cwd.`,
        );
      }

      writeJsonAtomic(`${jobDir}/input.json`, { model: resolved.remoteId, ...params });
      const submissionSignal = await acquireSubmission(rateLimiter, signal);
      onUpdate?.(okResult('Submitting video task…'));
      await submitTask(adapter, resolved, params, submissionSignal, (submission) => {
        saveSingleJob(outputDir, {
          jobId,
          kind: 'single',
          modelId: resolved.remoteId,
          providerStyle: resolved.provider.style,
          providerBaseUrl: resolved.provider.baseUrl,
          frameHashes,
          updatedAt: new Date().toISOString(),
          ...submission,
        });
      });
      return await finishJob(
        loadSingleJob(outputDir, jobId)!,
        resolved.provider,
        adapter,
        outputDir,
        signal,
        onUpdate,
      );
    } catch (error) {
      return handleGenerateError(error, outputDir, jobId);
    } finally {
      release();
    }
  };

  /** Poll an existing handle to completion and download the clip. */
  const finishJob = async (
    manifest: SingleJobManifest,
    provider: ResolvedProvider,
    adapter: VideoProviderAdapter,
    outputDir: string,
    signal?: AbortSignal,
    onUpdate?: (partial: TextResult) => void,
  ): Promise<TextResult> => {
    const handle = manifest.handle as RemoteTaskHandle;
    const jobDir = resolveJobDirInsideOutput(outputDir, singleJobDir(outputDir, manifest.jobId));
    try {
      onUpdate?.(okResult(`Task ${handle.taskId} submitted; polling…`));
      saveSingleJob(outputDir, { ...manifest, state: 'polling' });
      const startedAt = Date.now();
      let reports = 1;
      const meta = await collectTask({
        adapter,
        provider,
        handle,
        signal,
        videoPath: `${jobDir}/video.mp4`,
        onTick: (_attempt, phase) => {
          const elapsedMs = Date.now() - startedAt;
          if (elapsedMs >= reports * 30_000) {
            reports = Math.floor(elapsedMs / 30_000) + 1;
            onUpdate?.(okResult(`Still ${phase}… (${Math.round(elapsedMs / 1000)}s elapsed)`));
          }
        },
        onDownload() {
          saveSingleJob(outputDir, { ...manifest, state: 'downloading' });
          onUpdate?.(okResult('Task finished; downloading clip…'));
        },
      });

      saveSingleJob(outputDir, { ...manifest, state: 'done', videoPath: meta.path });
      recordJob?.({
        jobId: manifest.jobId,
        kind: 'single',
        videoPath: meta.path,
      });
      return okResult(
        `Video clip ready: ${meta.path} (${(meta.bytes / 1_000_000).toFixed(1)} MB). Job id: ${manifest.jobId}.`,
        { jobId: manifest.jobId, videoPath: meta.path, bytes: meta.bytes, taskId: handle.taskId },
      );
    } catch (error) {
      if (error instanceof CancelledError || signal?.aborted) {
        if (
          signal?.reason?.name !== 'TimeoutError' &&
          (await cancelTask({ adapter, provider, handle }))
        ) {
          const next = { ...manifest, state: 'failed' as const, error: 'cancelled remotely' };
          delete next.handle;
          saveSingleJob(outputDir, next);
          return errResult(`Remote task ${handle.taskId} was cancelled.`, {
            jobId: manifest.jobId,
            taskId: handle.taskId,
            state: 'failed',
          });
        }
        saveSingleJob(outputDir, { ...manifest, state: 'polling_stopped' });
        return errResult(
          `Stopped locally. NOTE: the remote task ${handle.taskId} may still be running and billable — local stop does not cancel it (Ark task-cancellation support is unverified). Resume polling with video_generate jobId "${manifest.jobId}" once it should have finished.`,
          { jobId: manifest.jobId, taskId: handle.taskId, state: 'polling_stopped' },
        );
      }
      return handleGenerateError(error, outputDir, manifest.jobId);
    }
  };

  const handleGenerateError = (error: unknown, outputDir: string, jobId: string): TextResult => {
    console.error(
      `[pi-video-gen] generate failed: ${toLogSummary(error)} (category=${classifyError(error).errorCategory})`,
    );
    const existing = loadSingleJob(outputDir, jobId);
    if (existing?.handle && existing.state !== 'done') {
      const terminal = error instanceof RemoteTaskFailedError;
      const ambiguous = error instanceof RemoteTaskNotFoundError;
      const next: SingleJobManifest = {
        ...existing,
        state: ambiguous ? 'ambiguous' : !terminal ? 'polling_stopped' : 'failed',
        error: error instanceof RemoteTaskFailedError ? error.providerMessage : toLogSummary(error),
      };
      if (terminal) delete next.handle;
      saveSingleJob(outputDir, next);
    }
    return errResult(
      error instanceof RemoteTaskNotFoundError
        ? `Job ${jobId} is no longer visible to the provider, but the paid task may still exist. Its handle was preserved. ${adoptionHint(jobId)}`
        : existing?.state === 'ambiguous' && !existing.handle
          ? `${errorMessageForUser(error)} ${adoptionHint(jobId)}`
          : errorMessageForUser(error),
      errorDetails(error, {
        jobId,
        state: loadSingleJob(outputDir, jobId)?.state,
        taskId: existing?.handle?.taskId,
      }),
    );
  };

  const savedJobDetails = (
    kind: 'render' | 'compose',
    specPath: string,
    ctx: VideoContext,
  ): Record<string, unknown> => {
    try {
      const requested = resolve(ctx.cwd, specPath);
      const jobSpec = kind === 'render' ? requested : realpathSync(requested);
      const timeline = kind === 'compose' && basename(requested) === 'timeline-input.json';
      if (basename(jobSpec) !== `${timeline ? 'timeline' : kind}-input.json`) return {};
      const outputDir = resolveOutputDir(settings, ctx.cwd);
      const jobDir = resolveJobDirInsideOutput(outputDir, dirname(jobSpec), kind === 'render');
      const manifest =
        kind === 'render'
          ? loadRenderJob(jobDir)
          : timeline
            ? loadTimelineJob(jobDir)
            : loadComposeJob(jobDir);
      if (!manifest) return {};
      return {
        jobId: manifest.jobId,
        state: manifest.state,
        ...('shots' in manifest
          ? {
              recoveryPath: renderRecoveryPath(realpathSync(outputDir), jobDir),
              shots: Object.entries(manifest.shots).map(([id, shot]) => ({
                id,
                state: shot.state,
                taskId: shot.handle?.taskId,
              })),
            }
          : {}),
      };
    } catch {
      return {};
    } // Invalid or missing persisted state supplies no recovery identity.
  };

  /** Shared C0 compose flow for the tool's execute() and `/video-gen compose`. */
  const runComposeTool = async (
    p: { composeSpecPath: string },
    ctx: VideoContext,
    signal?: AbortSignal,
    onUpdate?: (partial: TextResult) => void,
  ): Promise<TextResult> => {
    try {
      const name = p.composeSpecPath.split(/[\\/]/).pop() ?? '';
      if (name === 'timeline-input.json') {
        // Timeline compose (C1–C4): mixed media + overlays + TTS, local render.
        const result = await runTimeline({
          timelineSpecPath: p.composeSpecPath,
          cwd: ctx.cwd,
          settings,
          activeJobs,
          signal,
          onUpdate: (msg) => onUpdate?.(okResult(msg)),
        });
        recordJob?.({
          jobId: result.jobId,
          kind: 'timeline',
          finalVideoPath: result.finalVideoPath,
        });
        return okResult(
          `Promo video ready: ${result.finalVideoPath} (${result.segments} segments, ${result.durationSec.toFixed(1)}s). QC frames: ${result.qcFrames.join(', ')}. Job: ${result.jobId}.`,
          { ...result, qcStatus: result.qcFrames.length ? 'recorded' : 'not_performed' },
        );
      }
      if (name === 'hyperframes-input.json' || name === 'remotion-input.json') {
        const engine = name === 'hyperframes-input.json' ? 'hyperframes' : 'remotion';
        const label = engine === 'hyperframes' ? 'HyperFrames' : 'Remotion';
        if (!isProjectTrusted(ctx))
          return errResult('Video project execution requires a trusted project.');
        const ffmpeg = await resolveFfmpeg(settings.ffmpegPath, signal);
        if (!ffmpeg.runnable)
          return errResult(
            'ffmpeg is required for video project media validation. Run /video-gen doctor.',
          );
        const result = await runProject({
          engine,
          specPath: p.composeSpecPath,
          cwd: ctx.cwd,
          settings,
          activeJobs,
          trusted: isProjectTrusted(ctx),
          ffmpegPath: ffmpeg.path,
          signal,
        });
        recordJob?.({
          jobId: result.jobId,
          kind: engine,
          finalVideoPath: result.finalVideoPath,
        });
        return okResult(
          `${label} video ready: ${result.finalVideoPath}. Editable project: ${result.projectDir}. QC frames: ${result.qcFrames.join(', ') || 'not recorded'}. Job: ${result.jobId}.`,
          { ...result, qcStatus: result.qcFrames.length ? 'recorded' : 'not_performed' },
        );
      }
      // C0: lossless concat of existing clips.
      const result = await runCompose({
        requireWorkspaceMedia: ctx.requireWorkspaceMedia === true,
        composeSpecPath: p.composeSpecPath,
        cwd: ctx.cwd,
        settings,
        activeJobs,
        signal,
        onUpdate: (msg) => onUpdate?.(okResult(msg)),
      });
      recordJob?.({
        jobId: result.jobId,
        kind: 'compose',
        finalVideoPath: result.finalVideoPath,
      });
      return okResult(
        `Final video ready: ${result.finalVideoPath} (${result.clipCount} clips, lossless concat${result.resumed ? ', resumed' : ''}). Job: ${result.jobId}.`,
        result as unknown as Record<string, unknown>,
      );
    } catch (error) {
      console.error(
        `[pi-video-gen] video_compose failed: ${toLogSummary(error)} (category=${classifyError(error).errorCategory})`,
      );
      return errResult(
        errorMessageForUser(error),
        errorDetails(error, savedJobDetails('compose', p.composeSpecPath, ctx)),
      );
    }
  };

  /** Shared multi-shot render flow for the tool's execute() and `/video-gen render`. */
  const runRenderTool = async (
    p: { renderSpecPath: string; allowDegradations?: string[] | undefined },
    ctx: VideoContext,
    signal?: AbortSignal,
    onUpdate?: (partial: TextResult) => void,
  ): Promise<TextResult> => {
    try {
      const input = await readRenderInput(p.renderSpecPath, { cwd: ctx.cwd, settings, signal });
      const needsModel = input.spec.shots.some((shot) => !shot.videoPath);
      const resolved = needsModel ? (resolveModel(settings) ?? undefined) : undefined;
      if (needsModel && !resolved) {
        return errResult(
          `Cannot resolve model "${settings.defaultModel ?? DEFAULT_VIDEO_MODEL_ID}". Run /video-gen models, or fix pi-video-gen.defaultModel.`,
        );
      }
      const adapter = resolved ? PROVIDERS[resolved.provider.style].adapter : undefined;
      if (needsModel && !adapter) {
        return errResult(
          `Provider adapter "${resolved!.provider.style}" is unavailable in this build. Run /video-gen models or reinstall pi-video-gen.`,
        );
      }
      if (resolved && !resolved.provider.apiKey) {
        return errResult(
          missingKeyError(resolved.provider.style, resolved.provider.apiKeyPath).message,
        );
      }
      const ffmpeg = await resolveFfmpeg(settings.ffmpegPath, signal);
      if (!ffmpeg.runnable) {
        return errResult(
          `ffmpeg is not runnable (tried source: ${ffmpeg.source}). Set pi-video-gen.ffmpegPath in GLOBAL settings or FFMPEG_PATH, then /video-gen doctor.`,
        );
      }
      const result = await runRender({
        requireWorkspaceMedia: ctx.requireWorkspaceMedia === true,
        input,
        allowDegradations: p.allowDegradations,
        settings,
        cwd: ctx.cwd,
        resolved,
        adapter,
        activeJobs,
        rateLimiter,
        ffmpegPath: ffmpeg.path,
        trusted: isProjectTrusted(ctx),
        signal,
        onUpdate: (msg) => onUpdate?.(okResult(msg)),
      });
      const degradedNote =
        result.degraded.length > 0 ? ` Degradations applied: ${result.degraded.join('; ')}.` : '';
      recordJob?.({
        jobId: result.jobId,
        kind: 'render',
        finalVideoPath: result.finalVideoPath,
      });
      return okResult(
        `Final video ready: ${result.finalVideoPath} (${result.shotsDone} shots). QC: ${result.qcReportPath ?? 'not recorded'}; frames: ${result.qcFrames.join(', ') || 'not recorded'}.${result.editableProjectDir ? ` Editable project: ${result.editableProjectDir}.` : ''} Job: ${result.jobId}.${degradedNote}`,
        {
          ...result,
          qcStatus: result.qcReportPath || result.qcFrames.length ? 'recorded' : 'not_performed',
        },
      );
    } catch (error) {
      console.error(
        `[pi-video-gen] video_render failed: ${toLogSummary(error)} (category=${classifyError(error).errorCategory})`,
      );
      return errResult(
        errorMessageForUser(error),
        errorDetails(error, savedJobDetails('render', p.renderSpecPath, ctx)),
      );
    }
  };

  const capabilities = () => {
    const info = listModelRegistry(settings);
    const resolved = resolveModel(settings);
    const lines = [
      `Active model: ${info.activeId}${info.activeResolved ? '' : ' (NOT resolvable — check pi-video-gen.defaultModel)'}`,
    ];
    if (resolved) {
      const c = resolved.entry.capabilities;
      lines.push(
        `Provider: ${resolved.provider.style} (key ${resolved.provider.apiKey ? 'ready' : 'MISSING'})`,
        `Durations: ${c.durationValues?.join(', ') ?? `${c.durations[0]}-${c.durations[1]}`}s; Resolutions: ${c.resolutions.join('/')}; Aspect ratios: ${c.aspectRatios.join(', ')}`,
        `Native audio: ${c.nativeAudio ? 'yes' : 'no'}; First+last frame: ${c.supportsFirstLastFrame ? 'yes' : 'no'}; Max reference images: ${c.maxReferenceImages}`,
        `Trusted asset references: ${supportsReferenceAssets(resolved.provider.style) ? c.referenceAssetModalities?.join(', ') || 'none' : 'none'}; Max videos: ${c.maxReferenceVideos ?? 0}; Max audios: ${c.maxReferenceAudios ?? 0}`,
      );
    }
    lines.push('Registered models:');
    for (const m of info.models) {
      lines.push(
        `- ${m.id} [${m.provider}] aliases: ${m.aliases.join(', ')} (key ${m.keyReady ? 'ready' : 'missing'})`,
      );
    }
    return okResult(lines.join('\n'), {
      ...info,
      totalModels: info.models.length,
      ...(resolved
        ? {
            provider: resolved.provider.style,
            keyReady: Boolean(resolved.provider.apiKey),
            capabilities: {
              ...resolved.entry.capabilities,
              ...(!supportsReferenceAssets(resolved.provider.style)
                ? { referenceAssetModalities: [] }
                : {}),
            },
          }
        : {}),
    });
  };
  return {
    capabilities,
    runGenerate,
    runComposeTool,
    runRenderTool,
    reloadSettings,
    activeJobs,
    get settings() {
      return settings;
    },
  };
}

type CommandContext = VideoContext & { signal?: AbortSignal | undefined };

export function videoCommand(
  runtime: ReturnType<typeof createVideoRuntime>,
  cli?: { pi: Pick<ExtensionAPI, 'getActiveTools' | 'getAllTools'>; registerTools: () => void },
) {
  const { runGenerate, runComposeTool, runRenderTool, reloadSettings, activeJobs } = runtime;
  const reply = (message: string, level: 'info' | 'error') => ({ message, level });
  return {
    description:
      'pi-video-gen: /video-gen [generate --visuals ".." --action ".." [--style .. --scene .. --asset-images asset-...]|render <spec>|compose <spec>|recover <jobId-or-recoveryPath>|models|reload|doctor]',
    async execute(args: string | undefined, ctx: CommandContext) {
      const tokens = (args ?? '').trim().split(/\s+/).filter(Boolean);
      const sub = tokens[0];

      if (sub === 'generate') {
        const parsed = parseGenerateFlags((args ?? '').trim().slice('generate'.length));
        if ('error' in parsed || Object.keys(parsed.flags).length === 0) {
          return reply(
            `${'error' in parsed ? `${parsed.error} ` : ''}Usage: /video-gen generate --visuals "..." --action "..." [--style "..."] [--scene "..."] [--effects "..."] [--audio "..."] [--consistency "..."] [--negative "..."] [--first-frame <path> --first-frame-sha256 <digest>] [--last-frame <path>] [--asset-images <id,id>] [--asset-videos <id,id>] [--asset-audios <id,id>] [--duration <sec>] [--ratio <ratio>]`,
            'error',
          );
        }
        const f = parsed.flags;
        const known = new Set([
          'style',
          'scene',
          'visuals',
          'action',
          'effects',
          'audio',
          'consistency',
          'negative',
          'first-frame',
          'first-frame-sha256',
          'last-frame',
          'asset-images',
          'asset-videos',
          'asset-audios',
          'duration',
          'ratio',
        ]);
        const unknown = Object.keys(f).filter((k) => !known.has(k));
        if (unknown.length > 0) {
          return reply(`Unknown flag(s): ${unknown.map((k) => `--${k}`).join(', ')}.`, 'error');
        }
        const durationSec = f.duration !== undefined ? Number(f.duration) : undefined;
        if (durationSec !== undefined && !Number.isInteger(durationSec)) {
          return reply(
            `--duration must be an integer number of seconds (got "${f.duration}").`,
            'error',
          );
        }
        const referenceAssets: ReferenceAsset[] = [];
        for (const [flag, modality] of [
          ['asset-images', 'image'],
          ['asset-videos', 'video'],
          ['asset-audios', 'audio'],
        ] as const) {
          if (f[flag] === undefined) continue;
          const ids = f[flag]!.split(',')
            .map((id) => id.trim())
            .filter(Boolean);
          if (ids.length === 0) {
            return reply(`--${flag} must contain at least one Asset ID.`, 'error');
          }
          referenceAssets.push(...ids.map((assetId) => ({ modality, assetId })));
        }
        const result = await runGenerate(
          {
            style: f.style,
            consistency: f.consistency,
            negative: f.negative,
            prompt: {
              scene: f.scene,
              visuals: f.visuals ?? '',
              action: f.action ?? '',
              effects: f.effects,
              audio: f.audio,
            },
            firstFrame: f['first-frame'],
            firstFrameSha256: f['first-frame-sha256'],
            lastFrame: f['last-frame'],
            referenceAssets,
            durationSec,
            aspectRatio: f.ratio,
          },
          ctx,
          ctx.signal,
        );
        return reply(result.content[0]!.text, result.isError ? 'error' : 'info');
      }

      if (sub === 'reload') {
        reloadSettings(ctx);
        cli?.registerTools();
        return reply('pi-video-gen settings reloaded.', 'info');
      }

      if (sub === 'compose') {
        const specPath = (args ?? '').trim().slice('compose'.length).trim();
        if (!specPath) {
          return reply(
            'Usage: /video-gen compose <jobDir/compose-input.json|timeline-input.json|hyperframes-input.json|remotion-input.json>',
            'error',
          );
        }
        const result = await runComposeTool({ composeSpecPath: specPath }, ctx, ctx.signal);
        return reply(result.content[0]!.text, result.isError ? 'error' : 'info');
      }

      if (sub === 'render') {
        const specPath = tokens[1];
        if (!specPath) {
          return reply('Usage: /video-gen render <jobDir/render-input.json>', 'error');
        }
        const result = await runRenderTool({ renderSpecPath: specPath }, ctx, ctx.signal);
        return reply(result.content[0]!.text, result.isError ? 'error' : 'info');
      }

      if (sub === 'recover') {
        // Manual resolution of ambiguous or cancelled shots. Paths:
        //   reset → explicitly authorize generation of an absent or cancelled shot
        //   adopt → the task exists remotely, track it and resume polling
        const jobId = tokens[1];
        if (!jobId) {
          return reply(
            'Usage: /video-gen recover <jobId> adopt <taskId> (single) or /video-gen recover <recoveryPath> [shotId reset|adopt <taskId>] (render)\nWithout arguments, lists ambiguous and cancelled shots of the job.',
            'error',
          );
        }
        // A bare ID still selects a top-level job. Never search by basename.
        let parts: string[];
        try {
          parts = recoveryPathParts(jobId);
        } catch {
          return reply(`Invalid job id "${jobId}".`, 'error');
        }
        const outputDir = resolveOutputDir(runtime.settings, ctx.cwd);
        const requestedJobDir = join(outputDir, ...parts);
        const singleTaskId = tokens[3];
        // Preserve "recover <jobId> adopt reset" for a render shot named "adopt".
        const renderReset =
          parts.length === 1 &&
          singleTaskId === 'reset' &&
          existsSync(manifestPathFor(requestedJobDir));
        if (
          parts.length === 1 &&
          tokens[2] === 'adopt' &&
          tokens.length === 4 &&
          singleTaskId &&
          !renderReset
        ) {
          try {
            adoptSingleTask(outputDir, jobId, singleTaskId, activeJobs);
            return reply(
              `Job ${jobId} now tracks task ${singleTaskId}. Resume video_generate with jobId "${jobId}".`,
              'info',
            );
          } catch (error) {
            return reply(errorMessageForUser(error), 'error');
          }
        }
        let manifest: ReturnType<typeof loadRenderJob>;
        let jobDir: string;
        try {
          if (await pathIsMissing(requestedJobDir)) {
            return reply(`No render job found with id "${jobId}".`, 'error');
          }
          jobDir = resolveJobDirInsideOutput(outputDir, requestedJobDir, jobId === '.');
          manifest = loadRenderJob(jobDir);
        } catch (error) {
          return reply(errorMessageForUser(error), 'error');
        }
        if (!manifest) {
          return reply(`No render job found with id "${jobId}".`, 'error');
        }

        // tokens: recover <recoveryPath> [shotId] [reset|adopt <taskId>]
        const shotId = tokens[2];
        if (!shotId) {
          const blocked = Object.entries(manifest.shots).filter(
            ([, st]) => st.state === 'ambiguous',
          );
          if (blocked.length === 0) {
            return reply(`Job ${jobId} has no ambiguous or cancelled shots.`, 'info');
          }
          const lines = [`Job ${jobId}: ${blocked.length} shot(s) need a decision.`];
          for (const [shotId, shot] of blocked) {
            if (shot.cancelled) {
              lines.push(
                `  ${shotId}: cancelled. To authorize a new paid generation: /video-gen recover ${jobId} ${shotId} reset`,
              );
              continue;
            }
            lines.push(
              `  ${shotId}: a paid task MAY exist. Check the provider console, then either`,
              `    /video-gen recover ${jobId} ${shotId} reset            (nothing was created → re-render)`,
              `    /video-gen recover ${jobId} ${shotId} adopt <taskId>  (task exists → resume polling)`,
            );
          }
          return reply(lines.join('\n'), 'info');
        }

        // Form: /video-gen recover <recoveryPath> <shotId> reset|adopt <taskId>
        const action = tokens[3];
        if (!action) {
          return reply(`Usage: /video-gen recover ${jobId} <shotId> reset|adopt <taskId>`, 'error');
        }
        try {
          assertSafeId(shotId, 'shot');
        } catch {
          return reply(`Invalid shot id "${shotId}".`, 'error');
        }
        let release: (() => void) | undefined;
        try {
          release = activeJobs.acquire(jobDir);
          // Re-read under the lock: the job may have advanced since the list/read above.
          manifest = loadRenderJob(jobDir);
          if (!manifest) {
            return reply(`No render job found with id "${jobId}".`, 'error');
          }
          const shot = manifest.shots[shotId];
          if (!shot) {
            return reply(`No shot "${shotId}" in job ${jobId}.`, 'error');
          }
          if (shot.cancelled && action !== 'reset') {
            return reply('A cancelled shot can only be reset for a new paid generation.', 'error');
          }
          if (shot.state !== 'ambiguous') {
            return reply(
              `Shot "${shotId}" is not ambiguous (state: ${shot.state}). Nothing to resolve.`,
              'info',
            );
          }

          if (action === 'reset') {
            manifest.shots[shotId] = { state: 'pending', attempt: shot.attempt ?? 1 };
            saveRenderJob(jobDir, manifest);
            return reply(
              `Shot "${shotId}" reset to pending. Rerun video_render with the same render-input.json to re-render it.`,
              'info',
            );
          }
          if (action === 'adopt') {
            const taskId = tokens[4];
            if (!isTaskId(taskId)) {
              return reply(`Usage: /video-gen recover ${jobId} ${shotId} adopt <taskId>`, 'error');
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
            return reply(
              `Shot "${shotId}" now tracks remote task ${taskId}. Rerun video_render with the same render-input.json to resume polling and download.`,
              'info',
            );
          }
          return reply(`Unknown recover action "${action}" — use reset or adopt.`, 'error');
        } catch (error) {
          return reply(errorMessageForUser(error), 'error');
        } finally {
          release?.();
        }
      }

      if (sub === 'models') {
        return reply(runtime.capabilities().content[0]!.text, 'info');
      }

      if (sub === 'doctor') {
        const result = await runDoctor(ctx);
        return reply(result.content[0]!.text, 'info');
      }

      return reply(
        'pi-video-gen commands:\n  /video-gen generate --visuals ".." --action ".." [--style ".." --scene ".."]  Generate one model clip\n  /video-gen render <spec>      Run a mixed-shot script with recovery\n  /video-gen compose <spec>     Concat, FFmpeg timeline, or HyperFrames/Remotion project\n  /video-gen recover <jobId> adopt <taskId>  Adopt a confirmed single task\n  /video-gen recover <recoveryPath>  List or resolve render shots (reset/adopt)\n  /video-gen models             List registered models\n  /video-gen reload             Reload settings\n  /video-gen doctor             Check environment (ffmpeg, CJK fonts, keys, image_generate, output dir)',
        'info',
      );
    },
  };

  async function runDoctor(ctx: CommandContext): Promise<TextResult> {
    const checks: string[] = [];

    // 1. video provider key + model resolution
    const resolved = resolveModel(runtime.settings);
    if (!resolved) {
      checks.push(
        `❌ defaultModel "${runtime.settings.defaultModel ?? DEFAULT_VIDEO_MODEL_ID}" not in registry — fix pi-video-gen.defaultModel`,
      );
    } else {
      const label = providerLabel(resolved.provider.style);
      checks.push(`✅ model: ${resolved.entry.id} [${resolved.provider.style}]`);
      checks.push(
        resolved.provider.apiKey
          ? `✅ ${label} API key configured`
          : `❌ ${label} API key missing — set apiKey for the active provider in global or agent-dir Pi settings`,
      );
    }

    // 2. ffmpeg (multi-shot concat; resolution chain: settings → env → bundled → PATH)
    const ffmpeg = await resolveFfmpeg(runtime.settings.ffmpegPath, ctx.signal);
    const h264Ffmpeg = await resolveGplFfmpeg(runtime.settings.ffmpegPath, ctx.signal);
    const ffmpegFeatures = ffmpeg.runnable
      ? await probeFfmpegFeatures(ffmpeg.path, ctx.signal)
      : undefined;
    const h264Features = !h264Ffmpeg.runnable
      ? undefined
      : h264Ffmpeg.path === ffmpeg.path
        ? ffmpegFeatures
        : await probeFfmpegFeatures(h264Ffmpeg.path, ctx.signal);
    const formatFeatures = (path: string, features: { available: string[]; missing: string[] }) =>
      `${basename(path)}; has: ${features.available.join(', ') || 'none'}; lacks: ${features.missing.join(', ') || 'none'}`;
    checks.push(
      ffmpegFeatures
        ? `✅ ffmpeg found (source: ${ffmpeg.source}) — ${formatFeatures(ffmpeg.path, ffmpegFeatures)}`
        : `❌ ffmpeg not runnable (source tried: ${ffmpeg.source}) — reinstall pi-video-gen to restore its platform package, or set pi-video-gen.ffmpegPath in global/agent-dir settings`,
    );
    const ffprobe = await resolveFfprobe(runtime.settings.ffmpegPath, ctx.signal);
    checks.push(
      ffprobe.runnable
        ? `✅ ffprobe found (source: ${ffprobe.source})`
        : `⚠️ ffprobe not runnable (source tried: ${ffprobe.source}) — needed for video_compose stream prechecks`,
    );
    checks.push(
      h264Features
        ? `✅ libx264 encoder available (source: ${h264Ffmpeg.source}) — ${formatFeatures(h264Ffmpeg.path, h264Features)}`
        : '⚠️ libx264 encoder unavailable — timeline output.codec "h264" will not work; use "mpeg4" or configure a compatible ffmpeg',
    );
    const missingTextFilters = ffmpegFeatures
      ? NATIVE_TEXT_FILTERS.filter(
          (filter) =>
            ffmpegFeatures.missing.includes(filter) &&
            (h264Features?.missing.includes(filter) ?? true),
        )
      : [];
    if (missingTextFilters.length)
      checks.push(
        `ℹ️ native FFmpeg filters unavailable: ${missingTextFilters.join(', ')} — burn CJK text via video_compose overlays, or render it into frames before encoding`,
      );

    // 3. local CJK font (required by Sharp/SVG timeline overlays)
    checks.push(
      (await hasCjkFont(ctx.signal))
        ? '✅ CJK font available for local text overlays'
        : '❌ CJK font missing — install PingFang, Microsoft YaHei, Noto Sans CJK, or WenQuanYi before rendering Chinese overlays',
    );

    // 4. image_generate presence (image stages live in pi-image-gen)
    try {
      const pi = cli?.pi;
      if (!pi?.getAllTools || !pi.getActiveTools) throw Error('Tool inventory unavailable');
      const all = pi.getAllTools();
      const active = pi.getActiveTools();
      const registered = all.some((t) => t.name === 'image_generate');
      const enabled = active.includes('image_generate');
      checks.push(
        registered && enabled
          ? `✅ image_generate registered and active (pi-image-gen)`
          : `⚠️ image_generate ${registered ? 'registered but inactive' : 'not found'} — multi-shot workflows need pi-image-gen installed; check its config with /image-gen list`,
      );
    } catch {
      checks.push('⚠️ could not check image_generate availability on this runtime');
    }

    // 5. output dir writable
    const outputDir = resolveOutputDir(runtime.settings, ctx.cwd);
    try {
      mkdirSync(outputDir, { recursive: true });
      const probeDir = mkdtempSync(join(outputDir, '.doctor-probe-'));
      try {
        writeFileSync(join(probeDir, 'probe'), 'ok', { encoding: 'utf-8', flag: 'wx' });
      } finally {
        rmSync(probeDir, { recursive: true, force: true });
      }
      checks.push(`✅ output dir writable: ${outputDir}`);
    } catch {
      checks.push(`❌ output dir not writable: ${outputDir}`);
    }

    // 6. trust status
    checks.push(
      isProjectTrusted(ctx)
        ? '✅ project trusted (project-level pi-video-gen settings: whitelisted keys only)'
        : 'ℹ️ project not trusted — project-level .pi/settings.json is ignored',
    );

    return okResult(checks.join('\n'));
  }
}
