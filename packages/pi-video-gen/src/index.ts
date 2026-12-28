import { classifyError, withAgentToolErrors } from '@amaster.ai/pi-shared';
import { StringEnum } from '@earendil-works/pi-ai';
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { resolveModel } from './config.js';
import { errorMessageForUser, toLogSummary } from './errors.js';
import {
  createVideoRuntime,
  errorDetails,
  errResult,
  type GenerateToolParams,
  videoCommand,
} from './feature.js';
import * as mediaTools from './media-tools.js';
import { timelineOptions } from './media-tools.js';
import { PROVIDERS } from './registry.js';
import { supportsReferenceAssets } from './request.js';
import { videoCapabilitiesOutputSchema, videoJobOutputSchema } from './tool-output.js';
import type { VideoModelCapabilities } from './types.js';

export { createVideoRuntime, videoCommand } from './feature.js';

/** Capability-driven schema for video_generate (mirrors pi-image-gen's approach). */
function buildGenerateParams(caps: VideoModelCapabilities | null, formats: string) {
  return Type.Object({
    prompt: Type.Optional(
      Type.Object(
        {
          scene: Type.Optional(
            Type.String({
              description:
                'Setting of the clip. REQUIRED when no firstFrame is passed (text-to-video).',
            }),
          ),
          visuals: Type.String({
            description:
              'Camera, framing, composition (e.g. "Slow push-in from medium shot to close-up, shallow depth of field").',
          }),
          action: Type.String({ description: 'In-frame action/movement.' }),
          effects: Type.Optional(
            Type.String({
              description:
                'Time-varying visuals a static frame cannot carry: transformations, lighting shifts, particles, atmosphere.',
            }),
          ),
          audio: Type.Optional(
            Type.String({
              description:
                'Audio cues when the active model has nativeAudio (e.g. "[Sound Effect] rain; [Speaker] Alice (soft): line").',
            }),
          ),
          visibleCharacters: Type.Optional(
            Type.Array(Type.String(), {
              description: 'Ids of characters (from the characters param) appearing in this clip.',
            }),
          ),
        },
        {
          description:
            'Structured per-shot prompt. Fields are assembled into labeled sections ([Scene]/[Visuals]/[Action]/[Effects]/[Audio]) — write content, not a pre-joined string. Required for a fresh generation; omit when resuming an interrupted job via jobId.',
        },
      ),
    ),
    style: Type.Optional(
      Type.String({
        description:
          'Film-level look: genre, quality, render texture (e.g. "cinematic, 8K, shallow DoF, film grain"). REQUIRED when no firstFrame is passed.',
      }),
    ),
    characters: Type.Optional(
      Type.Array(
        Type.Object({
          id: Type.String(),
          description: Type.String({ description: 'Appearance + outfit.' }),
        }),
        {
          description:
            'Reusable character registry; shots inline a character via prompt.visibleCharacters.',
        },
      ),
    ),
    consistency: Type.Optional(
      Type.String({
        description:
          'Consistency directive appended to the prompt (e.g. "Face, hair and outfit stay identical throughout, no morphing or drift").',
      }),
    ),
    negative: Type.Optional(
      Type.String({
        description: 'Negative directive (e.g. "no text, watermarks, or subtitles").',
      }),
    ),
    firstFrame: Type.Optional(
      Type.String({
        description: `Path to a regular ${formats} first-frame image inside the session cwd. The path may be absolute or relative; symlinks and paths outside cwd are rejected.`,
      }),
    ),
    firstFrameSha256: Type.Optional(
      Type.String({
        pattern: '^[0-9a-fA-F]{64}$',
        description:
          'SHA-256 of the selected firstFrame. Pass the digest from Image Studio unchanged. A mismatch stops generation before submission.',
      }),
    ),
    ...(caps?.supportsFirstLastFrame
      ? {
          lastFrame: Type.Optional(
            Type.String({
              description: `Path to a regular ${formats} last-frame image inside the session cwd for first+last-frame interpolation.`,
            }),
          ),
        }
      : {}),
    ...(caps?.referenceAssetModalities?.length
      ? {
          referenceAssets: Type.Optional(
            Type.Array(
              Type.Object({
                modality: StringEnum(caps.referenceAssetModalities),
                assetId: Type.String({
                  description:
                    'Asset ID from the current provider account/project. Use an asset-... ID for Volcengine or a numeric ID for Sand, with an optional asset:// prefix.',
                }),
              }),
              {
                description:
                  'Provider-managed trusted assets in prompt-numbering order. In the prompt refer to Image 1, Video 1, or Audio 1; never write the Asset ID.',
              },
            ),
          ),
        }
      : {}),
    durationSec: Type.Optional(
      Type.Integer({
        ...(caps
          ? {
              minimum: caps.durations[0],
              maximum: caps.durations[1],
              ...(caps.durationValues ? { enum: caps.durationValues } : {}),
            }
          : {}),
        description: caps?.durationValues
          ? `Clip duration in seconds: ${caps.durationValues.join(', ')} for the active model.`
          : caps
            ? `Clip duration in seconds, integer ${caps.durations[0]}-${caps.durations[1]} for the active model.`
            : 'Clip duration in seconds (model-dependent).',
      }),
    ),
    aspectRatio: caps
      ? Type.Optional(
          StringEnum(caps.aspectRatios, { description: 'Aspect ratio for the active model.' }),
        )
      : Type.Optional(Type.String({ description: 'Aspect ratio (model-dependent).' })),
    jobId: Type.Optional(
      Type.String({
        description:
          'Resume a previous single-clip job by id (from an interrupted call) instead of submitting a new paid task.',
      }),
    ),
  });
}

export default function piVideoGenExtension(pi: ExtensionAPI): void {
  const registerTool = (tool: ToolDefinition) =>
    pi.registerTool({ ...tool, execute: withAgentToolErrors(tool, pi, 'pi-video-gen') });
  const runtime = createVideoRuntime((job) => pi.appendEntry('video-gen:last-job', job));
  const { runGenerate, runComposeTool, runRenderTool, reloadSettings } = runtime;
  const registerTools = () => {
    const active = resolveModel(runtime.settings);
    const caps = active?.entry.capabilities ?? null;
    const schemaCaps =
      caps && !supportsReferenceAssets(active?.provider.style)
        ? { ...caps, referenceAssetModalities: undefined }
        : caps;

    registerTool({
      name: mediaTools.video_generate.name,
      label: 'Generate Video Clip',
      description: mediaTools.video_generate.description,
      outputSchema: videoJobOutputSchema,
      parameters: buildGenerateParams(
        schemaCaps,
        active ? PROVIDERS[active.provider.style].imageFormats.join('/') : 'png/jpg/webp',
      ),
      promptSnippet:
        'Generate one short video clip from a structured prompt (paid, minutes) or resume a saved clip by jobId',
      promptGuidelines: [
        "Before composing prompts for video_generate or video_render, read the video-gen skill, then call video_capabilities to learn the active model's duration range, aspect ratios, audio support, and first/last-frame support — do not assume.",
        'Fill the structured prompt fields; never a pre-joined string. visuals + action are always required; style + scene are required when no firstFrame anchors the clip; use effects for transformations or lighting shifts a static frame cannot carry.',
        mediaTools.paidApproval,
        'For video_generate with an Image Studio draft, pass both firstFrame and firstFrameSha256 exactly as supplied. On a mismatch request a fresh selection, never drop the digest.',
        'For Veo 3.1, Veo 3.1 Fast, and Veo 3.1 Lite, use a duration of exactly 4, 6, or 8 seconds.',
        'Only pass lastFrame when the user needs first+last-frame interpolation and the active model supports it.',
        'For Seedance references containing recognizable real people, use a preset-avatar or authorized-person Asset ID from the current account/project. Pass it through referenceAssets and refer to it in the prompt as Image 1, Video 1, or Audio 1 — never as the Asset ID.',
        'If a call is interrupted, resume with the returned jobId instead of submitting a new task (avoids double billing); prompt is not needed on resume.',
        'If video_generate reports an ambiguous submission, do not resubmit. Ask the user to verify the task in the provider console and use the recovery command with the confirmed task ID.',
      ],
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        try {
          return await runGenerate(params as GenerateToolParams, ctx, signal, onUpdate);
        } catch (error) {
          console.error(
            `[pi-video-gen] video_generate failed: ${toLogSummary(error)} (category=${classifyError(error).errorCategory})`,
          );
          return errResult(errorMessageForUser(error), errorDetails(error));
        }
      },
    });

    registerTool({
      name: mediaTools.video_compose.name,
      label: 'Compose Video Clips',
      description: mediaTools.video_compose.description,
      outputSchema: videoJobOutputSchema,
      parameters: Type.Object({
        composeSpecPath: Type.String({
          description:
            'Path to <jobDir>/compose-input.json, timeline-input.json, hyperframes-input.json, or remotion-input.json. The parent directory is the immutable job under the video-gen output directory.',
        }),
      }),
      promptSnippet:
        'Compose existing assets locally by concat, FFmpeg timeline with bgmVolume and muted video looping, or a trusted HyperFrames/Remotion project; no paid video model',
      promptGuidelines: [
        'Read the video-gen skill and follow its concat or timeline workflow before writing the video_compose spec. Local composition skips video_capabilities and paid-model gates.',
        'Default to HyperFrames (hyperframes-input.json) for new editable UI, charts and typography. Preserve existing or explicitly requested Remotion projects (remotion-input.json). Both require a trusted local project, installed project dependencies and Chrome. Choose compose-input.json for lossless concat or timeline-input.json for FFmpeg overlays and narration; optional narration sends text to Microsoft Edge TTS.',
        'For HyperFrames and Remotion, use optional qcTimesSec (up to 32 seconds-based timestamps) to inspect important handoffs before, during and after the transition. Review returned QC frames; recorded evidence does not establish motion or audio acceptance.',
        'For C0: every ordered stream across all clips must match (codec/resolution/fps/timebase/pix_fmt/sample-rate/audio layout) — mismatches are reported via ffprobe, never silently transcoded. Do NOT use for AI video generation (use video_generate/video_render).',
        'For timeline: each segment contains exactly one image or video. Video uses numeric durationSec with optional trimStartSec, fit, and sourceAudio; image may use auto duration and motion.',
        timelineOptions,
        'Reuse suitable existing images/screenshots/clips first; use image_generate for missing visuals or explicitly requested replacements. Put Chinese titles in overlay and use subtitles.mode "burn" when narration subtitles must appear directly in the frames.',
        'Timeline TTS failures stop by default. Set ttsFailureMode "silent-subtitles" in timeline-input.json only after the user explicitly accepts silent audio with preserved subtitles.',
        'Narration is not fully local: require an explicit voice such as "edge-tts:zh-CN-YunyangNeural" only after disclosing that narration text is sent to Microsoft Edge TTS.',
        'Local compute — no paid-model confirmation needed, but tell the user the segment/clip count and planned duration before calling.',
        'The spec is immutable per job directory: rerunning the same path resumes identical input; changing input means a NEW job directory.',
      ],
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        return runComposeTool(params as { composeSpecPath: string }, ctx, signal, onUpdate);
      },
    });

    registerTool({
      name: mediaTools.video_render.name,
      label: 'Render Multi-Shot Video',
      description: mediaTools.video_render.description,
      outputSchema: videoJobOutputSchema,
      parameters: Type.Object({
        renderSpecPath: Type.String({
          description:
            'Path to <jobDir>/render-input.json. The parent directory must live under the video-gen output dir and acts as the (immutable) job. Rerunning the same path resumes; revisions require a NEW job directory.',
        }),
        allowDegradations: Type.Optional(
          Type.Array(StringEnum(['first-frame-only'] as const), {
            description: 'Explicit user-approved downgrades for capability mismatches.',
          }),
        ),
      }),
      promptSnippet:
        'Run a multi-shot video script and resume existing tasks without replacing cancelled shots',
      promptGuidelines: [
        'Read the video-gen skill. Use video_render for a prepared batch needing automation or recovery. Paid approval applies only to generated shots; all-local scripts need no model key or paid confirmation.',
        'Each shot chooses videoPath for existing media or prompt plus firstFramePath/referenceAssets for generation. Optional assembly selects timeline, HyperFrames (default for new animation), or Remotion; editable projects are preflighted before the first model submit.',
        'For each shot, either generate required local frames via image_generate and record their returned paths, or pass current-account provider assets in referenceAssets. Recognizable real-person references sent to Seedance must use preset-avatar or authorized-person assets.',
        'render-input.json carries structured prompts: film-level style/characters/consistency/negative, per-shot prompt.{scene,visuals,action,effects,audio,visibleCharacters} — the plugin assembles the labeled prompt text; never pre-join a prompt string.',
        'The spec is immutable per job directory: rerunning the same path resumes identical input; revisions go in a NEW job directory.',
        'For manual recovery, use the returned recoveryPath relative to the output directory. A nested job can share its jobId with a different top-level job.',
        'Interrupting may cancel queued shots. Rerun the same spec to collect surviving tasks. Get explicit approval for a new charge before resetting a cancelled shot.',
      ],
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        return runRenderTool(
          params as { renderSpecPath: string; allowDegradations?: string[] },
          ctx,
          signal,
          onUpdate,
        );
      },
    });

    registerTool({
      name: mediaTools.video_capabilities.name,
      label: 'Video Model Capabilities',
      description: mediaTools.video_capabilities.description,
      outputSchema: videoCapabilitiesOutputSchema,
      parameters: Type.Object({}),
      promptSnippet: 'Show active video model capabilities and registered models',
      async execute() {
        return runtime.capabilities();
      },
    });
  };

  pi.on('session_start', async (_event: unknown, ctx: ExtensionContext) => {
    reloadSettings(ctx);
    registerTools();
  });

  const command = videoCommand(runtime, { pi, registerTools });
  pi.registerCommand('video-gen', {
    description: command.description,
    async handler(args, ctx) {
      const result = await command.execute(args, ctx);
      ctx.ui.notify(result.message, result.level);
    },
  });
}
