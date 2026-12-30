import { StringEnum } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import {
  capabilitySizeDescription,
  hasAspectRatioKnob,
  hasImageSizeKnob,
  referenceImageDescription,
} from './capabilities.js';
import { listConfiguredProviders, listKnownModelIds, resolveModel } from './config.js';
import { ImageGenError } from './errors.js';
import { PROVIDER_IDS } from './models.js';
import type { ImageRegistry } from './pi-model.js';
import { PROVIDERS } from './registry.js';
import type {
  ApiStyle,
  GenerateImageParams,
  ImageGenResult,
  ImageGenSettings,
  ImageModelCapabilities,
} from './types.js';

/**
 * Quality levels advertised for providers whose `quality` vocabulary we have
 * verified: the built-in OpenAI gpt-image and OpenRouter image APIs. This is
 * deliberately NOT applied by wire format — a custom OpenAI-compatible provider
 * may use a different vocabulary (e.g. DALL·E 3 uses "standard"/"hd") or none at
 * all, so matching `api: "openai"` does not imply these values. See
 * {@link resolveImageToolCapabilities}.
 */
export const QUALITY_VALUES = ['low', 'medium', 'high', 'auto'] as const;

/** Provider-derived shape decisions for the `image_generate` schema. */
export interface ImageToolCapabilities {
  /** Active provider wire format, or null when the default model is unset/unresolvable. */
  api: ApiStyle | 'pi' | null;
  textOnly?: boolean;
  /** Allowed `quality` enum values, or null to omit `quality` from the schema entirely. */
  quality: readonly string[] | null;
  /**
   * Active model's capability contract — drives which of size/aspectRatio/
   * imageSize/n appear and with what enums, patterns, and descriptions. Null
   * (unset/unresolvable model, or a custom model with no contract) yields the
   * fully-generic fallback schema.
   */
  model: ImageModelCapabilities | null;
}

export function describeImageSettings(settings: ImageGenSettings, registry?: ImageRegistry) {
  const providers = listConfiguredProviders(settings);
  const defaultModel = settings.defaultModel?.trim();
  let activeLine = `Default model: ${defaultModel ?? '(not set — configure pi-image-gen.defaultModel in settings.json)'}`;
  if (defaultModel) {
    const resolved = resolveModel(defaultModel, settings, registry);
    if ('registry' in resolved) {
      const { model } = resolved;
      activeLine += `\n  routes to: Pi registry ${model.provider} [${model.api}]`;
    } else if ('error' in resolved) {
      activeLine += `\n  ! ${resolved.error}`;
    } else {
      const provider = resolved.provider;
      const keyOk = Boolean(provider.apiKey);
      activeLine += `\n  routes to: ${provider.id} [${provider.api}] ${provider.builtIn ? '' : '(custom) '}${keyOk ? 'apiKey: set' : 'apiKey: MISSING'}`;
    }
  }
  const lines = [
    activeLine,
    `Output dir: ${settings.outputDir ?? '.pi/images'}`,
    '',
    'Configured providers:',
    ...(providers.length
      ? providers.map((p) => {
          const tags: string[] = [`[${p.api}]`];
          if (!p.builtIn) tags.push('(custom)');
          if (p.catchAll) tags.push('(catch-all — accepts any model)');
          else if (p.modelCount > 0)
            tags.push(`(${p.modelCount} model${p.modelCount === 1 ? '' : 's'})`);
          return `  - ${p.id} ${tags.join(' ')}`;
        })
      : [`  (none — set ${PROVIDER_IDS.map((id) => PROVIDERS[id].envVar).join(' / ')})`]),
    '',
    'Built-in models:',
    ...listKnownModelIds().map((m) => `  - ${m}`),
  ];
  return lines.join('\n');
}

/**
 * The `low`/`medium`/`high`/`auto` vocabulary is specific to OpenAI's **gpt-image**
 * family. Other OpenAI-wire models served under the same API use a different
 * vocabulary — DALL·E 3, for instance, takes `standard`/`hd` — so matching the
 * wire format (or even the built-in `openai` provider) is not enough; we must
 * see a gpt-image model id.
 *
 * This holds for two routes to gpt-image:
 *   - the built-in OpenAI provider (remote id `gpt-image-2`), and
 *   - OpenRouter, whose remote id embeds the underlying model (`openai/gpt-image-2`).
 *
 * It deliberately excludes `openai/dall-e-3` (built-in openai, but non-gpt-image)
 * and OpenRouter routes to non-OpenAI models (`bytedance-seed/seedream-4.5`, …).
 */
function honorsGptImageQuality(api: ApiStyle, remoteId: string): boolean {
  if (api !== 'openai' && api !== 'openrouter') return false;
  return /(?:^|\/)gpt-image/i.test(remoteId);
}

/**
 * Derive the provider-dependent schema shape from settings.
 *
 * `quality` is exposed (as a constrained enum) ONLY when the resolved model is a
 * built-in-routed OpenAI gpt-image model — via the built-in `openai` provider or
 * OpenRouter (see {@link honorsGptImageQuality}). For everything else — Gemini,
 * DashScope/Qwen, Ark/Seedream (no such knob), non-gpt-image OpenAI models like
 * DALL·E 3 (different vocabulary), and any custom provider (unknown vocabulary) —
 * `quality` is omitted so the model never sees a knob whose legal values we can't
 * guarantee. When the default model is unset or fails to resolve, we fall back to
 * the fully-featured schema so the tool stays usable and `execute` can surface a
 * friendly config error.
 */
export function resolveImageToolCapabilities(
  settings: ImageGenSettings,
  registry?: ImageRegistry,
): ImageToolCapabilities {
  const defaultModel = settings.defaultModel?.trim();
  if (!defaultModel) return { api: null, quality: QUALITY_VALUES, model: null };
  const resolved = resolveModel(defaultModel, settings, registry);
  if ('registry' in resolved)
    return {
      api: 'pi',
      quality: null,
      model: null,
      textOnly: !resolved.model.input.includes('image'),
    };
  if ('error' in resolved) return { api: null, quality: QUALITY_VALUES, model: null };
  const { provider } = resolved;
  const quality =
    provider.builtIn && honorsGptImageQuality(provider.api, resolved.remoteId)
      ? /(?:^|\/)gpt-image-2\.[56](?:-|$)/i.test(resolved.remoteId)
        ? [...QUALITY_VALUES, 'xhigh', 'max']
        : QUALITY_VALUES
      : null;
  return { api: provider.api, quality, model: resolved.capabilities ?? null };
}

/**
 * Fallback description for the `size` parameter when the active model has no
 * capability contract (custom providers without a registry match). Models
 * with a contract get a precise description from {@link capabilitySizeDescription}.
 */
export function sizeDescription(api: ApiStyle | null): string {
  if (api === 'ark') {
    return 'Image size such as "2048x2048". Seedream 5.0 / 5.0-lite / 4.5 require 2K or larger — "1024x1024" fails with InvalidParameter; only Seedream 4.0 accepts 1K sizes.';
  }
  return 'Image size hint such as "1024x1024". Provider-specific; ignored if unsupported.';
}

/** Capability-independent part of the `image` parameter description. */
const IMAGE_PARAM_BASE =
  'Optional reference image(s) for image-to-image / edit / style transfer / character preservation. Each entry MUST be either (a) a regular image file inside the session cwd — absolute or relative — or (b) a public http(s) URL. Symlinks, Base64 strings, and data: URIs are rejected; write raw image bytes to a file under cwd first. For a single image pass ["path"]. Multi-image conditioning is supported by OpenAI gpt-image-2, Gemini, and Qwen sync models. To iterate on a previous output inside cwd, pass that file path here.';

function supportsVariants(caps: ImageToolCapabilities): boolean {
  return caps.api !== 'pi' && caps.api !== 'ark' && (!caps.model || caps.model.nMax > 1);
}

/**
 * Build the `image_generate` parameter schema for the resolved capabilities.
 * The invariant params are always present; everything else is shaped by the
 * active model's contract so the LLM sees exactly the knobs the provider
 * honors, with the documented values as ADVICE in enums and descriptions:
 * - `size` carries the model's documented form and limits in its description
 *   (never a schema pattern — the provider validates; private deployments may
 *   diverge from the cloud docs) and is hidden for Gemini-style models and
 *   models that declare `sizes: []`;
 * - `aspectRatio` / `imageSize` appear only for models that honor them
 *   (imageSize only when more than one tier exists);
 * - `n` carries the documented ceiling in its description (no `maximum`) and
 *   is hidden for models with no count knob;
 * - `image` spells out the model's documented reference-image contract;
 * - `quality` appears only when {@link resolveImageToolCapabilities} says the
 *   active provider honors it.
 */
export function buildImageToolParameters(caps: ImageToolCapabilities): Type.TObject {
  const model = caps.model;
  const aspectRatios = model && hasAspectRatioKnob(model) ? model.aspectRatios : undefined;
  const tieredImageSizes = model && hasImageSizeKnob(model) ? model.imageSizes : undefined;
  const showSize = !aspectRatios && model?.sizes?.length !== 0;
  const sizeText =
    caps.api === 'pi'
      ? 'Resolution supported by the Pi image model, e.g. 1K or 2K.'
      : showSize
        ? ((model ? capabilitySizeDescription(model) : null) ?? sizeDescription(caps.api))
        : null;
  return Type.Object({
    prompt: Type.String({
      description:
        'Describe the subject, intended use, composition, and constraints. For edits, specify what changes and what must stay unchanged.',
    }),
    ...(caps.textOnly
      ? {}
      : {
          imageSha256: Type.Optional(
            Type.String({
              description:
                'SHA-256 of image[0] from an Image Studio edit draft. Keep the supplied digest unchanged.',
            }),
          ),
          image: Type.Optional(
            Type.Array(Type.String(), {
              description: model
                ? `${IMAGE_PARAM_BASE} ${referenceImageDescription(model)}`
                : IMAGE_PARAM_BASE,
            }),
          ),
        }),
    ...(supportsVariants(caps)
      ? {
          n: Type.Optional(
            Type.Number({
              minimum: 1,
              // Advisory only: the suggested count goes in the description,
              // not a schema `maximum` — a private deployment may legitimately
              // differ from the cloud docs, and the provider's error is the
              // backstop. The no-contract fallback keeps the original wording.
              description: model
                ? `Number of images. Default 1 (integer; we recommend up to ${model.nMax}).`
                : 'Number of images. Default 1 (integer).',
            }),
          ),
        }
      : {}),
    ...(showSize && sizeText
      ? {
          size: Type.Optional(
            model?.sizes
              ? StringEnum(model.sizes, { description: sizeText })
              : Type.String({ description: sizeText }),
          ),
        }
      : {}),
    ...(caps.api === 'pi'
      ? {
          aspectRatio: Type.Optional(
            Type.String({
              description: 'Aspect ratio supported by the Pi image model, e.g. 16:9.',
            }),
          ),
        }
      : {}),
    ...(aspectRatios
      ? {
          aspectRatio: Type.Optional(
            StringEnum(aspectRatios, {
              description: 'Aspect ratio for the active model (it has no pixel-size knob).',
            }),
          ),
          ...(tieredImageSizes
            ? {
                imageSize: Type.Optional(
                  StringEnum(tieredImageSizes, {
                    description:
                      'Output resolution tier for the active model (uppercase "K"). Omit for the default tier.',
                  }),
                ),
              }
            : {}),
        }
      : {}),
    ...(caps.quality
      ? {
          quality: Type.Optional(
            StringEnum(caps.quality, {
              description: `Quality level honored by the active provider: ${caps.quality.join(', ')}. Start with the default or requested setting; adjust for observed detail or legibility problems.`,
            }),
          ),
        }
      : {}),
    filename: Type.Optional(Type.String({ description: 'Filename prefix (without extension).' })),
    outputDir: Type.Optional(
      Type.String({
        description:
          'Directory to write images into. Relative paths resolve against the session cwd.',
      }),
    ),
  });
}

/**
 * Build the tool's prompt guidelines for the resolved capabilities. Most bullets
 * are provider-independent; the `quality` tip is included only when the schema
 * actually exposes a `quality` param, so guidance never references a knob the
 * model cannot use.
 */
export function buildImageGuidelines(caps: ImageToolCapabilities): string[] {
  const guidelines = [
    'Read the `image-gen` skill bundled with this package before using image_generate; it contains the prompt-shaping workflow.',
    'Use image_generate for bitmap assets: photos, illustrations, textures, sprites, product/UI mockups, concept art. Do NOT use it for icons, logos, or diagrams that should match existing repo-native SVG/vector/CSS/canvas assets — edit or write those directly instead.',
    ...(caps.textOnly
      ? []
      : [
          'Generate vs edit: with no `image`, or when `image` entries are only style/composition/mood references, this is a fresh generation. To modify an existing image while preserving most of it, pass that image and describe the change as an edit.',
        ]),
    ...(supportsVariants(caps)
      ? [
          '`n` produces variants of ONE prompt, not distinct assets. For several different assets, make one image_generate call per asset with its own prompt (do not raise `n` to cover distinct subjects).',
        ]
      : []),
    ...(caps.textOnly
      ? []
      : [
          'When an Image Studio edit supplies imageSha256, keep the selected image first and pass the digest unchanged to image_generate. If it changed, ask for a fresh selection.',
          'For edits and multi-image conditioning, label each reference by role (e.g. "Image 1: edit target; Image 2: style reference") and restate invariants every iteration ("change only X; keep Y unchanged") to reduce drift.',
        ]),
    'Inspect generated images with an available image-viewing tool before claiming requirements passed; report what remains unverified if inspection is unavailable.',
    'For text inside an image, quote the exact string verbatim, preserving capitalization and punctuation; specify placement, repetition count, and whether extra text is allowed. Spell uncommon words letter-by-letter when accuracy matters.',
  ];
  guidelines.push(
    caps.quality
      ? 'Prefer one targeted change per iteration over rewriting the whole prompt. Start with the default or requested `quality`; adjust it for observed detail or legibility problems.'
      : 'Prefer one targeted change per iteration over rewriting the whole prompt.',
  );
  if (caps.model && hasAspectRatioKnob(caps.model)) {
    guidelines.push(
      'The active model has no pixel-`size` knob — set `aspectRatio` (and `imageSize` where offered) instead; passing `size` is rejected.',
    );
  }
  guidelines.push(
    'The active model is fixed in settings — there is no `model` parameter. If generation fails on model/size, run /image-gen list and tell the user which supported setting or parameter to adjust.',
  );
  return guidelines;
}

/**
 * Format a generated-image result as text the LLM can paste verbatim into its
 * reply. Uses inline markdown image syntax with the file stem as the alt text.
 */
export function formatToolResultText(
  result: ImageGenResult & { totalImages?: number; truncated?: boolean },
): string {
  const lines: string[] = [
    `Generated ${result.totalImages ?? result.images.length} image(s) via ${result.provider} (${result.model}). Show each one to the user as inline markdown — copy the lines below verbatim into your reply:`,
    '',
    ...result.images.flatMap((img) => {
      const alt = altFromPath(img.path);
      const md = `![${alt}](${markdownImageUrl(img.path)})`;
      return img.revisedPrompt ? [md, `> revised prompt: ${img.revisedPrompt}`] : [md];
    }),
  ];
  if (result.truncated)
    lines.push('Image metadata truncated; totalImages is the full generated count.');
  return lines.join('\n');
}

/**
 * Markdown-safe image URL for a saved absolute path — valid CommonMark for
 * any host renderer (desktop, TUI, CLI alike):
 * - Windows drive-letter paths (`C:\…`) become percent-encoded
 *   `file:///C:/…` URLs — markdown URL sanitizers read `C:` as an unknown
 *   URI scheme and strip the img `src` otherwise.
 * - POSIX paths stay bare absolute paths; only markdown/URL-unsafe
 *   characters are percent-escaped, so clean paths stay byte-identical.
 * Hand-rolled (not pathToFileURL) so the Windows case behaves the same on
 * every OS and stays testable off-Windows.
 */
export function markdownImageUrl(absolutePath: string): string {
  const drive = /^([A-Za-z]:)[\\/]/.exec(absolutePath)?.[1];
  if (!drive) return escapeMarkdownUnsafe(absolutePath);
  const segments = absolutePath
    .slice(3)
    .split(/[\\/]+/)
    .filter(Boolean)
    .map(encodeUrlSegment);
  return `file:///${drive}/${segments.join('/')}`;
}

/**
 * file:// URLs must be ASCII, so Windows path segments get full
 * percent-encoding; ( ) additionally need escaping (encodeURIComponent
 * leaves them) or they unbalance the markdown link destination.
 */
function encodeUrlSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[()]/g, hexEscape);
}

/**
 * Escape just the characters that break a bare path inside a markdown link
 * destination or a URL parse: whitespace, # ? % < > and ( ). Everything else
 * — including CJK — passes through byte-identical, so POSIX paths that render
 * inline today keep their exact current output.
 */
function escapeMarkdownUnsafe(path: string): string {
  return path.replace(/[\s#%()?<>]/g, hexEscape);
}

function hexEscape(ch: string): string {
  return `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
}

/**
 * Format a generated-image result as a plain-text summary for `ctx.ui.notify`,
 * which renders a status line rather than markdown. Lists the saved absolute
 * paths (and any revised prompt) without `![](…)` syntax, which notify would
 * otherwise show literally.
 */
export function formatCommandSummary(result: ImageGenResult): string {
  const header = `Generated ${result.images.length} image(s) via ${result.provider} (${result.model}):`;
  const lines = result.images.flatMap((img) =>
    img.revisedPrompt
      ? [`  ${img.path}`, `    revised prompt: ${img.revisedPrompt}`]
      : [`  ${img.path}`],
  );
  return [header, ...lines].join('\n');
}

/**
 * Derive a markdown `alt` from the saved file path. We use the filename without
 * its extension so the user-supplied `filename` (or our auto-generated stamp)
 * shows up in the rendered image label, not the model id.
 */
export function altFromPath(absolutePath: string): string {
  const segments = absolutePath.split(/[\\/]/);
  const base = segments[segments.length - 1] ?? 'image';
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  // Escape `]` so the markdown link doesn't break if the filename has one.
  return stem.replace(/\]/g, '\\]') || 'image';
}

// The Work catalog spans multiple machines. Validate against the selected model's CLI schema.
export function validateImageToolInput(params: GenerateImageParams, schema: Type.TObject) {
  const fields = schema.properties;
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
}
