import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';
import { resolveOutputDir } from '../config.js';
import { VideoGenError } from '../errors.js';
import type { VideoGenSettings } from '../types.js';
import { assertSafeId } from './store.js';

// Resolve the file itself before reading. A link inside a job can point outside the output root.
export async function readJobSpec(
  kind: 'render' | 'compose',
  path: string,
  {
    cwd,
    settings,
    signal,
  }: { cwd: string; settings: VideoGenSettings; signal?: AbortSignal | undefined },
) {
  signal?.throwIfAborted();
  const name = `${kind}-input.json`;
  const requested = resolve(cwd, path);
  const unreadable = () => {
    signal?.throwIfAborted();
    throw new VideoGenError(
      `Video spec not readable. Expected <jobDir>/${name} under the video-gen output directory.`,
      `${kind}: spec unreadable`,
    );
  };
  const file = await realpath(requested).catch(unreadable);
  const jobDir = dirname(file);
  const root = await realpath(resolveOutputDir(settings, cwd)).catch(() => undefined);
  if (!root || (jobDir !== root && !jobDir.startsWith(`${root}${sep}`))) {
    throw new VideoGenError(
      `The ${kind} job directory must live under the video-gen output directory (.video-gen).`,
      `${kind}: job outside outputDir`,
    );
  }
  const jobId = basename(jobDir);
  assertSafeId(jobId, 'job');
  if (basename(file) !== name || basename(requested) !== name)
    throw new VideoGenError(
      `The ${kind} spec file must be named ${name} inside the job directory.`,
      `${kind}: spec name`,
    );
  if (!(await lstat(file).catch(unreadable)).isFile()) unreadable();
  const specRaw = await readFile(file, { encoding: 'utf8', signal }).catch(unreadable);
  return { jobDir, jobId, specRaw };
}
