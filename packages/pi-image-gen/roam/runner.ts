import { extractErrorCause, agentToolErrorResult } from '@amaster.ai/pi-shared';
import { resolveHome, resolveConfigDir } from '@amaster.ai/pi-shared/settings';
import { pathToFileURL } from 'node:url';
import { resolve, relative, isAbsolute, sep, join } from 'node:path';
import { imageOutput } from '../src/tool-output.js';
import { markdownImageUrl } from '../src/index.js';
import { loadImageGenSettings } from '../src/config.js';
import { generateImage } from '../src/generate.js';
import { errorMessageForUser } from '../src/errors.js';
import type { GenerateImageParams } from '../src/types.js';
import { readFile, mkdir, lstat } from 'node:fs/promises';

// Follow the managed Pi launcher's version pointer. Never resolve a runtime from the workspace.
async function imageRegistry(signal: AbortSignal) {
  const install = join(resolveHome(), 'install');
  const version = await readFile(join(install, 'current-version'), {
    encoding: 'utf8',
    signal,
  }).catch((e) => {
    if (e.code !== 'ENOENT') throw e;
    return '';
  });
  if (!version) return;
  const release = version.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(release)) throw Error('Invalid managed Pi version');
  const entry = join(
    install,
    'releases',
    release,
    'node_modules',
    '@earendil-works',
    'pi-coding-agent',
    'dist',
    'index.js',
  );
  const { ModelRuntime, ModelRegistry }: typeof import('@earendil-works/pi-coding-agent') =
    await import(pathToFileURL(entry).href);
  const config = resolveConfigDir();
  const runtime = await ModelRuntime.create({
    modelsPath: join(config, 'models.json'),
    authPath: join(config, 'auth.json'),
    modelsStorePath: join(config, 'models-store.json'),
    allowModelNetwork: false,
    signal,
  });
  return { registry: new ModelRegistry(runtime), runtime };
}

export async function main(params: GenerateImageParams, stop: AbortSignal) {
  let models: Awaited<ReturnType<typeof imageRegistry>>;
  try {
    const cwd = process.cwd();
    const settings = loadImageGenSettings(cwd, false);
    if (
      !params.prompt.trim() ||
      (params.filename && !/^[\p{L}\p{N}_-][\p{L}\p{N} ._-]{0,99}$/u.test(params.filename))
    )
      throw Error('Invalid prompt or filename');
    const configured = params.outputDir ?? settings.outputDir;
    const outputDir = configured?.trim() ? configured : '.pi/images';
    // Explicit tool paths stay in the workspace. Only trusted settings may select an external folder.
    const target = resolve(cwd, outputDir);
    const rel = relative(cwd, target);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
      if (params.outputDir !== undefined) throw Error('Use an output folder inside the workspace');
    } else {
      let dir = cwd;
      for (const part of rel.split(sep).filter(Boolean)) {
        dir = join(dir, part);
        await mkdir(dir).catch((e) => {
          if (e.code !== 'EEXIST') throw e;
        });
        if (!(await lstat(dir)).isDirectory()) throw Error('Unsafe image directory');
      }
    }
    const signal = AbortSignal.any([stop, AbortSignal.timeout(285000)]);
    if (settings.defaultModel?.includes('/')) models = await imageRegistry(signal);
    const result = imageOutput(
      await generateImage(
        { ...params, outputDir: target },
        { cwd, settings, signal, registry: models?.registry },
      ),
    );
    const data = {
      ...result,
      images: result.images.map((img) => ({
        ...img,
        markdown: '![image](' + markdownImageUrl(img.path) + ')',
      })),
    };
    console.log(JSON.stringify({ data }));
  } catch (e) {
    const cause = extractErrorCause(e);
    const error = agentToolErrorResult({
      code: 'image_generate_failed',
      message: errorMessageForUser(e).slice(0, 2048),
      ...(cause ? { cause: { message: cause } } : {}),
    });
    console.log(JSON.stringify({ error: error.content[0]!.text }));
  } finally {
    await models?.runtime.dispose();
  }
}
