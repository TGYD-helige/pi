import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { VideoGenError } from './errors.js';

function isInside(path: string): boolean {
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

export async function approvedMediaPath(sourcePath: string, cwd: string, label: string) {
  const absolute = resolve(cwd, sourcePath);
  if (!isInside(relative(resolve(cwd), absolute))) {
    throw new VideoGenError(
      `${label} must be inside the approved project directory.`,
      'media outside cwd',
    );
  }
  const info = await lstat(absolute).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink()) {
    throw new VideoGenError(`${label} is not readable.`, 'media unreadable');
  }
  const root = await realpath(cwd);
  const canonical = await realpath(absolute);
  if (!isInside(relative(root, canonical))) {
    throw new VideoGenError(
      `${label} must be inside the approved project directory.`,
      'media outside cwd',
    );
  }

  return canonical;
}
