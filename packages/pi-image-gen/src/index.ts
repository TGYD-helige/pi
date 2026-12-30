import { classifyError, withAgentToolErrors } from '@amaster.ai/pi-shared';
import { isProjectTrusted } from '@amaster.ai/pi-shared/settings';
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { loadImageGenSettings } from './config.js';
import { errorMessageForUser, toLogSummary } from './errors.js';
import {
  buildImageGuidelines,
  buildImageToolParameters,
  describeImageSettings,
  formatCommandSummary,
  formatToolResultText,
  resolveImageToolCapabilities,
  validateImageToolInput,
} from './feature.js';
import { generateImage } from './generate.js';
import * as mediaTools from './media-tools.js';
import type { ImageRegistry } from './pi-model.js';
import { imageOutput, imageOutputSchema, imageToolFailure } from './tool-output.js';
import type { GenerateImageParams, ImageGenResult, ImageGenSettings } from './types.js';

export { loadImageGenSettings, resolveModel } from './config.js';
export { errorMessageForUser, toLogSummary } from './errors.js';
export * from './feature.js';
export { generateImage } from './generate.js';
export type { GenerateImageParams, ImageGenSettings } from './types.js';

export default function piImageGenExtension(pi: ExtensionAPI): void {
  const registerTool = (tool: ToolDefinition) =>
    pi.registerTool({ ...tool, execute: withAgentToolErrors(tool, pi, 'pi-image-gen') });
  let settings: ImageGenSettings = {};
  let sessionCwd = process.cwd();

  // Single generate path shared by the tool's execute() and the /image-gen
  // generate command, so options construction and signal wiring can't drift
  // between the two. Callers layer their own result formatting / error surface
  // on top (a tool result vs. a UI notification).
  const runGenerate = (
    params: GenerateImageParams,
    cwd: string,
    registry: ExtensionContext['modelRegistry'] | undefined,
    signal?: AbortSignal,
  ): Promise<ImageGenResult> => {
    const opts: Parameters<typeof generateImage>[1] = { cwd, settings, registry };
    if (signal) opts.signal = signal;
    return generateImage(params, opts);
  };

  // Register (or re-register) the tool with a schema shaped for the currently
  // configured provider. `registerTool` is keyed by name, so a repeat call
  // overwrites the previous definition — we call this on session_start (once
  // settings are loaded) and again after `/image-gen reload`, so the parameter
  // set always reflects the active model. Notably, `quality` only appears for
  // providers whose API honors it; the model never sees a no-op knob it would
  // otherwise have to reason about.
  const registerImageTool = (registry: ImageRegistry): void => {
    const caps = resolveImageToolCapabilities(settings, registry);
    const parameters = buildImageToolParameters(caps);
    registerTool({
      name: mediaTools.image_generate.name,
      outputSchema: imageOutputSchema,
      label: 'ImageGen',
      description: caps.textOnly
        ? 'Generate an image from text. This model cannot edit or accept reference images. Show the saved image using the inline markdown from the result.'
        : mediaTools.image_generate.description,
      promptSnippet: caps.textOnly
        ? 'Generate raster images from text only.'
        : 'Generate or edit raster images (photos, illustrations, textures, mockups). Not for icons/logos/diagrams that should be repo-native SVG/CSS/canvas.',
      promptGuidelines: buildImageGuidelines(caps),
      parameters: parameters as never,
      async execute(_toolCallId: string, rawParams: unknown, signal, _onUpdate, ctx) {
        const params = rawParams as GenerateImageParams;
        const cwd = ctx?.cwd ?? sessionCwd;
        try {
          validateImageToolInput(params, parameters);
          const result = imageOutput(await runGenerate(params, cwd, ctx?.modelRegistry, signal));
          return {
            content: [{ type: 'text' as const, text: formatToolResultText(result) }],
            details: result,
            structuredContent: result,
          };
        } catch (error) {
          console.error(
            `[pi-image-gen] image_generate failed: ${toLogSummary(error)} (category=${classifyError(error).errorCategory})`,
          );
          return imageToolFailure(error);
        }
      },
    });
  };

  pi.on('session_start', async (_event: unknown, ctx: ExtensionContext) => {
    sessionCwd = ctx.cwd;
    settings = loadImageGenSettings(ctx.cwd, isProjectTrusted(ctx));
    registerImageTool(ctx.modelRegistry);
  });

  pi.registerCommand('image-gen', {
    description: 'pi-image-gen: /image-gen [list|reload|generate <prompt>]',
    handler: async (args: string | undefined, ctx: ExtensionContext) => {
      const raw = (args ?? '').trim();
      const tokens = raw.split(/\s+/).filter(Boolean);
      if (tokens[0] === 'reload') {
        settings = loadImageGenSettings(ctx.cwd, isProjectTrusted(ctx));
        // Re-register so the schema (e.g. whether `quality` is exposed) tracks
        // the newly loaded model, not just the settings read at execute time.
        registerImageTool(ctx.modelRegistry);
        ctx.ui.notify('pi-image-gen settings reloaded.', 'info');
        return;
      }
      if (tokens[0] === 'generate') {
        const prompt = raw.slice(tokens[0].length).trim();
        if (!prompt) {
          ctx.ui.notify('Usage: /image-gen generate <prompt>', 'error');
          return;
        }
        const cwd = ctx.cwd ?? sessionCwd;
        try {
          const result = await runGenerate({ prompt }, cwd, ctx.modelRegistry, ctx.signal);
          // notify() renders as a plain status line, not markdown — surface a
          // readable path summary here rather than `![](…)` image syntax (which
          // would show up literally). The tool path keeps markdown for the LLM.
          ctx.ui.notify(formatCommandSummary(result), 'info');
        } catch (error) {
          // Terse category summary to stderr; the notify surface gets the fuller
          // (still body-free) sanitized message. See execute() and errors.ts.
          console.error(
            `[pi-image-gen] /image-gen generate failed: ${toLogSummary(error)} (category=${classifyError(error).errorCategory})`,
          );
          ctx.ui.notify(`image generation failed: ${errorMessageForUser(error)}`, 'error');
        }
        return;
      }
      ctx.ui.notify(describeImageSettings(settings, ctx.modelRegistry), 'info');
    },
  });
}
