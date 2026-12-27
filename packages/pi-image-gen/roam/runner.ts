import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveConfigDir } from '@amaster.ai/pi-shared/settings';
import { loadImageGenSettings, resolveConfiguredImage, resolveModel } from '../src/config.js';
import { ImageGenError } from '../src/errors.js';
import { generateImage } from '../src/generate.js';
import {
  buildImageToolParameters,
  describeImageSettings,
  markdownImageUrl,
  resolveImageToolCapabilities,
} from '../src/index.js';
import type { ImageRegistry } from '../src/pi-model.js';
import { imageOutput, imageToolFailure } from '../src/tool-output.js';
import type { GenerateImageParams } from '../src/types.js';

// Follow the managed Pi launcher's version pointer. Never resolve a runtime from the workspace.
async function imageRegistry(signal: AbortSignal) {
  // PI_AGENT_HOME selects runtime data, independently of where the launcher is installed.
  const root = process.env.PI_MANAGED_INSTALL_ROOT?.trim();
  let install = root || join(homedir(), '.pi', 'agent', 'install');
  if (!isAbsolute(install))
    throw new ImageGenError(
      'Set an absolute path for PI_MANAGED_INSTALL_ROOT. No request was sent.',
      'invalid managed Pi install root',
    );
  const readVersion = (dir: string) =>
    readFile(join(dir, 'current-version'), { encoding: 'utf8', signal }).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
      return undefined;
    });
  let version = await readVersion(install);
  if (version === undefined && !root) {
    // Keep older installations in an absolute, non-default agent home working.
    const home = process.env.PI_AGENT_HOME;
    if (!home || !isAbsolute(home) || join(home, 'install') === install) return;
    install = join(home, 'install');
    version = await readVersion(install);
    if (version === undefined) return;
  }
  const release = version?.trim();
  if (!release)
    throw new ImageGenError(
      'Check the managed Pi installation and its current-version file. No request was sent.',
      'missing managed Pi version',
    );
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

function outsideWorkspace(rel: string) {
  return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep);
}

async function outputDirectory(cwd: string, explicit?: string, configured?: string) {
  const trusted = explicit === undefined && configured?.trim();
  const path = explicit ?? configured;
  const target = resolve(cwd, path?.trim() ? path : '.pi/images');
  const rel = relative(cwd, target);
  // Only settings may intentionally select an external destination.
  if (trusted && (isAbsolute(trusted) || outsideWorkspace(rel))) return target;
  if (outsideWorkspace(rel)) throw Error('Use an output folder inside the workspace');
  let dir = cwd;
  for (const part of rel.split(sep).filter(Boolean)) {
    dir = join(dir, part);
    await mkdir(dir).catch((e) => {
      if (e.code !== 'EEXIST') throw e;
    });
    const entry = await lstat(dir);
    if (entry.isDirectory()) continue;
    if (!trusted || !entry.isSymbolicLink()) throw Error('Unsafe image directory');
    dir = await realpath(dir);
    if (outsideWorkspace(relative(cwd, dir)) || !(await lstat(dir)).isDirectory())
      throw new ImageGenError(
        'Set an absolute outputDir in Pi settings for a folder outside the workspace.',
        'unsafe output directory',
      );
  }
  return dir;
}

type ImageCatalog = ImageRegistry | { error: unknown; message: string; errorCategory: string };
export async function main(
  params: GenerateImageParams | { command: string },
  stop: AbortSignal,
  native?: ImageCatalog | (() => Promise<ImageCatalog | undefined>),
) {
  let models: Awaited<ReturnType<typeof imageRegistry>>;
  try {
    const cwd = process.cwd();
    const settings = loadImageGenSettings(cwd, false);
    if ('command' in params && params.command === 'reload') {
      console.log(JSON.stringify({ data: { message: 'pi-image-gen settings reloaded.' } }));
      return;
    }
    const signal = AbortSignal.any([stop, AbortSignal.timeout(285000)]);
    let registry: ImageRegistry | undefined;
    if (settings.defaultModel?.includes('/')) {
      const route = resolveConfiguredImage(settings.defaultModel, settings);
      if ('providerKey' in route && route.providerKey && route.remoteId) {
        models = await imageRegistry(signal);
        signal.throwIfAborted();
        registry = models?.registry;
        // Preserve the Work account when it already owns this selector.
        if (native && !registry?.findOfType('image', route.providerKey, route.remoteId)) {
          const fallback = resolveModel(settings.defaultModel, settings);
          if (!('provider' in fallback && fallback.provider.builtIn && fallback.provider.apiKey)) {
            const catalog = typeof native === 'function' ? await native() : native;
            signal.throwIfAborted();
            if (catalog && 'error' in catalog) {
              console.log(JSON.stringify({ data: catalog }));
              return;
            }
            if (catalog) registry = catalog;
          }
        }
      }
    }
    if ('command' in params) {
      const message = describeImageSettings(settings, registry);
      console.log(JSON.stringify({ data: { message } }));
      return;
    }
    if (!params.prompt.trim()) throw new ImageGenError('Prompt must not be empty.', 'empty prompt');
    const target = await outputDirectory(cwd, params.outputDir, settings.outputDir);
    const caps = resolveImageToolCapabilities(settings, registry);
    const fields = buildImageToolParameters(caps).properties;
    for (const [key, value] of Object.entries(params)) {
      if (!Object.hasOwn(fields, key))
        throw new ImageGenError(
          `The active image model does not support ${key}. No request was sent.`,
          'unsupported image option',
        );
      const field = fields[key]!;
      const choices = 'enum' in field ? field.enum : undefined;
      if (Array.isArray(choices) && !choices.includes(value))
        throw new ImageGenError(
          `Unsupported ${key} for the active image model. No request was sent.`,
          'unsupported image option',
        );
    }
    const result = imageOutput(
      await generateImage({ ...params, outputDir: target }, { cwd, settings, signal, registry }),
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
    const result = imageToolFailure(e);
    console.log(
      JSON.stringify({ data: { ...result.structuredContent, message: result.content[0]!.text } }),
    );
  } finally {
    await models?.runtime.dispose();
  }
}
