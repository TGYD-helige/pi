import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { VideoGenError } from './errors.js';

const MAX_FRAME_BYTES = 20 * 1024 * 1024;

function isInside(relativePath: string): boolean {
  return (
    relativePath === '' ||
    (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))
  );
}

export type FrameFormat = 'png' | 'jpg' | 'webp';

function detectFormat(bytes: Buffer): FrameFormat | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
    return 'webp';
}

export function frameFormat(bytes: Buffer, formats: readonly FrameFormat[]): FrameFormat {
  const format = detectFormat(bytes);
  if (!format || !formats.includes(format)) {
    throw new VideoGenError(
      `Reference frame is not a valid image for this provider (${formats.join('/')} required).`,
      'frame: invalid image',
    );
  }
  return format;
}

export async function readApprovedFrame(
  sourcePath: string,
  cwd: string,
  formats: readonly FrameFormat[] = ['png', 'jpg', 'webp'],
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const absolute = resolve(cwd, sourcePath);
  const lexicalRoot = resolve(cwd);
  const lexicalRelative = relative(lexicalRoot, absolute);
  if (!isInside(lexicalRelative)) {
    throw new VideoGenError(
      'Reference frame must be inside the approved project directory.',
      'frame: outside cwd',
    );
  }

  const info = await lstat(absolute).catch(() => null);
  if (!info) throw new VideoGenError('Reference frame is not readable.', 'frame: unreadable');
  if (info.isSymbolicLink()) {
    throw new VideoGenError('Reference frame must not be a symlink.', 'frame: symlink');
  }
  if (!info.isFile()) {
    throw new VideoGenError('Reference frame must be a regular file.', 'frame: not regular');
  }
  if (info.size > MAX_FRAME_BYTES) {
    throw new VideoGenError('Reference frame exceeds the size ceiling.', 'frame: too large');
  }

  const root = await realpath(cwd);
  const file = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const openedInfo = await file.stat();
    if (!openedInfo.isFile() || openedInfo.size > MAX_FRAME_BYTES) {
      throw new VideoGenError('Reference frame is invalid or too large.', 'frame: invalid');
    }
    const canonical = await realpath(absolute);
    const canonicalInfo = await lstat(canonical);
    const canonicalRelative = relative(root, canonical);
    if (!isInside(canonicalRelative)) {
      throw new VideoGenError(
        'Reference frame must be inside the approved project directory.',
        'frame: outside cwd',
      );
    }
    if (openedInfo.dev !== canonicalInfo.dev || openedInfo.ino !== canonicalInfo.ino) {
      throw new VideoGenError(
        'Reference frame changed while it was being validated.',
        'frame: changed during validation',
      );
    }
    const bytes = await file.readFile({ signal });
    signal?.throwIfAborted();
    frameFormat(bytes, formats);
    return bytes;
  } finally {
    await file.close();
  }
}

/** Publish only a complete frame. Hash the bytes read back from the final snapshot. */
export async function writeFrameSnapshot(dest: string, bytes: Buffer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const tmp = `${dest}.tmp-${randomUUID()}`;
  try {
    await writeFile(tmp, bytes, { flag: 'wx', signal });
    signal?.throwIfAborted();
    await rename(tmp, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await unlink(tmp).catch(() => {});
    throw error;
  }
  return readFile(dest, { signal });
}
