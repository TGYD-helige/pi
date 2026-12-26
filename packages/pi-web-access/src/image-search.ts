import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { ValidationError } from '@amaster.ai/pi-shared';
import { type Static, Type } from 'typebox';

const maxBytes = 32 * 1024 * 1024;
const coordinate = Type.Optional(Type.Number({ minimum: 0, maximum: 1 }));
const region = Type.Object(
  { x_min: coordinate, y_min: coordinate, x_max: coordinate, y_max: coordinate },
  { additionalProperties: false },
);
const reference = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    region: Type.Optional(region),
  },
  {
    additionalProperties: false,
    description:
      'Local image file inside the workspace. Optional crop coordinates range from 0 to 1.',
  },
);

export const reverseImageSearchParameters = Type.Object({
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 10000 })),
  image: Type.Optional(reference),
});

export type ImageSearchInput =
  | { query: string; image?: never }
  | { query?: string; image: Static<typeof reference> };

export function imageCommand(args: string) {
  const match = /^--image(?:\s+(?:"([^"]+)"|(\S+)))?(?:\s+([\s\S]+))?$/.exec(args);
  if (!match) return { query: args };
  const path = match[1] ?? match[2] ?? '';
  return { image: { path }, ...(match[3] && { query: match[3] }) };
}

function invalid(message: string): never {
  throw new ValidationError(message, 'invalid_request');
}

export async function resolveImageSearch(
  { query, image }: ImageSearchInput,
  cwd: string | undefined,
  signal: AbortSignal,
) {
  if (
    (query === undefined && !image) ||
    (query !== undefined &&
      (!query.trim() || query.length > 20000 || Array.from(query).length > 10000))
  ) {
    invalid('Supply a 1–10,000 character query or a reference image.');
  }
  if (!image) return;
  const { path, region } = image;
  if (!cwd || !path || /^\w+:\/\//i.test(path) || 'url' in image || 'base64' in image)
    invalid('Save the image in the workspace first, then supply image.path.');
  if (region) {
    const { x_min = 0, y_min = 0, x_max = 1, y_max = 1 } = region;
    if (!(0 <= x_min && x_min < x_max && x_max <= 1 && 0 <= y_min && y_min < y_max && y_max <= 1)) {
      invalid('Image region requires 0 ≤ min < max ≤ 1 on both axes.');
    }
  }

  signal.throwIfAborted();
  const bytes = await localImage(path, cwd, signal);
  signal.throwIfAborted();
  const magic = bytes.subarray(0, 12).toString('hex');
  if (!/^(89504e470d0a1a0a|ffd8ff|47494638(37|39)61|52494646.{8}57454250)/.test(magic))
    invalid('Expected a PNG, JPEG, GIF or WebP image.');
  return { base64: bytes.toString('base64'), region };
}

async function localImage(path: string, cwd: string, signal: AbortSignal) {
  try {
    const root = await realpath(cwd);
    const file = resolve(cwd, path);
    const rel = relative(root, await realpath(file));
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`))
      invalid('Image must be inside the workspace.');
    const expected = await stat(resolve(root, rel));
    if (!expected.isFile() || expected.size > maxBytes)
      invalid('Choose a regular image file up to 32 MiB.');
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (
        info.dev !== expected.dev ||
        info.ino !== expected.ino ||
        !info.isFile() ||
        info.size > maxBytes
      )
        invalid('Invalid image file.');
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
        if (!bytesRead) invalid('Image changed during read.');
        offset += bytesRead;
      }
      return bytes;
    } finally {
      await handle.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ValidationError) throw error;
    invalid('Could not read a workspace image. Check the path and permissions.');
  }
}
