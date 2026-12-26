import { constants } from 'node:fs';
import { open, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { ValidationError } from '@amaster.ai/pi-shared';

export const supportsLocalImages = process.platform === 'darwin' || process.platform === 'linux';
const maxBytes = 32 * 1024 * 1024;

function invalid(message: string): never {
  throw new ValidationError(message, 'invalid_request');
}

export async function readImageAsBase64(
  path: string,
  cwd: string | undefined,
  signal: AbortSignal,
): Promise<string> {
  if (!supportsLocalImages) invalid('Reverse image search requires macOS or Linux with procfs.');
  if (!cwd || !path || /^\w+:\/\//i.test(path))
    invalid('Supply a local image path inside the workspace.');
  signal.throwIfAborted();
  try {
    const root = await realpath(cwd);
    const rel = relative(cwd, resolve(cwd, path));
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`))
      invalid('Image must be inside the workspace.');
    const file = resolve(root, rel);
    // Darwin's O_NOFOLLOW_ANY (sys/fcntl.h) rejects symlinks in every component.
    // Linux exposes the actual opened file via procfs, independent of later path lookups.
    const noFollow = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW;
    const handle = await open(file, constants.O_RDONLY | noFollow | constants.O_NONBLOCK);
    try {
      if (process.platform === 'linux' && (await readlink(`/proc/self/fd/${handle.fd}`)) !== file)
        invalid('Image must be a regular workspace file without symlinks.');
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes)
        invalid('Choose a regular image file up to 32 MiB.');
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
        if (!bytesRead) invalid('Image changed during read.');
        offset += bytesRead;
      }
      signal.throwIfAborted();
      const magic = bytes.subarray(0, 12).toString('hex');
      if (!/^(89504e470d0a1a0a|ffd8ff|47494638(37|39)61|52494646.{8}57454250)/.test(magic))
        invalid('Expected a PNG, JPEG, GIF or WebP image.');
      return bytes.toString('base64');
    } finally {
      await handle.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ValidationError) throw error;
    invalid('Could not read a workspace image. Check the path and permissions.');
  }
}
