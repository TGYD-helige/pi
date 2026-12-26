import { lstat, mkdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentToolErrorResult, extractErrorCause } from '@amaster.ai/pi-shared';
import { resolveConfigDir, resolveHome } from '@amaster.ai/pi-shared/settings';
import { loadImageGenSettings } from '../src/config.js';
import { errorMessageForUser, ImageGenError } from '../src/errors.js';
import { generateImage } from '../src/generate.js';
import {
  buildImageToolParameters,
  markdownImageUrl,
  resolveImageToolCapabilities,
} from '../src/index.js';
import { imageOutput } from '../src/tool-output.js';
import type { GenerateImageParams } from '../src/types.js';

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
    if (!params.prompt.trim()) throw new ImageGenError('Prompt must not be empty.', 'empty prompt');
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
    const caps = resolveImageToolCapabilities(settings, models?.registry);
    const fields = buildImageToolParameters(caps).properties;
    for (const key of Object.keys(params)) {
      if (!Object.hasOwn(fields, key))
        throw new ImageGenError(
          `The active image model does not support ${key}. No request was sent.`,
          'unsupported image option',
        );
    }
    if (params.quality !== undefined && !caps.quality?.includes(params.quality))
      throw new ImageGenError(
        'Unsupported quality for the active image model. No request was sent.',
        'unsupported quality',
      );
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
