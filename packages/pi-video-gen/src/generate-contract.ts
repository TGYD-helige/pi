import type { BuiltInVideoModel, FilmPrompt, ReferenceAsset, ShotPrompt } from './types.js';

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

export function aspectRatioError(
  { id, capabilities }: BuiltInVideoModel,
  ratio: string | undefined,
) {
  if (ratio === undefined) return;
  if (!ratio.trim()) return 'aspectRatio must be a non-empty string when passed (e.g. "16:9").';
  if (!capabilities.aspectRatios.includes(ratio)) {
    return `aspectRatio must be one of ${capabilities.aspectRatios.join(', ')} for ${id} (got ${ratio}).`;
  }
}

// A previously submitted clip can still be collected after a catalog update.
export function durationError(
  {
    id,
    capabilities: {
      durations: [min, max],
      durationValues,
    },
  }: BuiltInVideoModel,
  duration: number | undefined,
  mode: 'range' | 'new' | 'resume',
  shotId?: string,
) {
  if (duration == null) return;
  if (!Number.isInteger(duration)) {
    return `durationSec must be a whole number of seconds (${min}-${max} for ${id}) — got ${duration}.`;
  }
  if (duration < min || duration > max) {
    return shotId
      ? `Shot "${shotId}" durationSec ${duration}s is outside ${min}-${max}s for ${id}.`
      : `durationSec must be ${min}-${max}s for ${id} (got ${duration}).`;
  }
  if (mode === 'new' && durationValues && !durationValues.includes(duration)) {
    const prefix = shotId ? `Shot "${shotId}" ` : '';
    return `${prefix}durationSec must be one of ${durationValues.join(', ')}s for ${id}.`;
  }
}
