import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { withAgentToolErrors } from '@amaster.ai/pi-shared';
import { VideoGenError } from '../src/errors.js';
import { createVideoRuntime, videoCommand } from '../src/index.js';
import { RoamQuota } from './coordination.ts';

type Runtime = ReturnType<typeof createVideoRuntime>;
type Input =
  | { action: 'video_gen'; args: { args?: string } }
  | { action: 'video_generate'; args: Parameters<Runtime['runGenerate']>[0] }
  | { action: 'video_compose'; args: { composeSpecPath: string } }
  | { action: 'video_render'; args: { renderSpecPath: string; allowDegradations?: string[] } }
  | { action: 'video_capabilities' };

async function checkOutputDirectory(cwd: string, configured = '.video-gen') {
  const target = resolve(cwd, configured);
  const outside = (rel: string) => rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  const path = relative(cwd, target);
  // As in Image Studio, a trusted setting can explicitly select an external destination.
  const parts = outside(path) ? [target] : path.split(sep);
  let dir = cwd;
  for (const part of parts) {
    dir = resolve(dir, part);
    const entry = await lstat(dir).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (!entry) return;
    if (entry.isDirectory()) continue;
    if (dir === target || !entry.isSymbolicLink()) throw Error('Unsafe job directory');
    if (outside(relative(cwd, await realpath(dir)))) throw Error('Unsafe job directory');
  }
}

export async function main(input: Input, stop: AbortSignal) {
  const execute = withAgentToolErrors(
    {
      name: input.action,
      execute: async () => {
        if (input.action === 'video_generate' && 'referenceImages' in input.args) {
          throw new VideoGenError(
            'Unsupported referenceImages. No video request was sent. Use firstFrame or supported referenceAssets.',
            'unsupported video reference parameter',
          );
        }
        const ctx = {
          cwd: process.cwd(),
          requireWorkspaceMedia: true,
          isProjectTrusted: () => false,
        };
        const runtime = createVideoRuntime(undefined, RoamQuota);
        runtime.reloadSettings(ctx);
        if (input.action === 'video_gen') {
          const args = input.args.args?.trim() ?? '';
          const [action, , recoveryEdit] = args.split(/\s+/, 3);
          if (action === 'recover' && recoveryEdit)
            throw new VideoGenError(
              'Roam recovery is read-only. Ask the user to verify the provider task and use /video-gen recover in Pi CLI for reset or adopt. No job was changed.',
              'manual recovery required',
            );
          if (!['', 'doctor', 'models', 'reload', 'recover'].includes(action ?? ''))
            throw new VideoGenError(
              'Use the corresponding video tool for this operation.',
              'invalid command',
            );
          if (action === 'recover' || action === 'doctor')
            await checkOutputDirectory(ctx.cwd, runtime.settings.outputDir);
          let message = '';
          let isError = false;
          await videoCommand(runtime, () => {}, {}).handler(args, {
            ...ctx,
            signal: stop,
            ui: {
              notify(text, level) {
                message = text.slice(0, 16384);
                isError = level === 'error';
              },
            },
          });
          if (isError) throw new VideoGenError(message, 'command failed');
          return {
            content: [{ type: 'text' as const, text: message }],
            details: { message },
            structuredContent: { message },
            isError: false,
          };
        }
        if (input.action === 'video_capabilities') return runtime.capabilities();
        await checkOutputDirectory(ctx.cwd, runtime.settings.outputDir);
        const signal = AbortSignal.any([stop, AbortSignal.timeout(3585000)]);
        return input.action === 'video_generate'
          ? runtime.runGenerate(input.args, ctx, signal)
          : input.action === 'video_compose'
            ? runtime.runComposeTool(input.args, ctx, signal)
            : runtime.runRenderTool(input.args, ctx, signal);
      },
    },
    undefined,
    'pi-video-gen',
  );
  const result = await execute();
  const recovery =
    result.isError &&
    result.structuredContent &&
    'jobId' in result.structuredContent &&
    result.structuredContent.jobId &&
    !(
      input.action === 'video_generate' &&
      'state' in result.structuredContent &&
      result.structuredContent.state === 'failed'
    )
      ? ' For CLI recovery, use the same working folder, Pi agent home, outputDir, model and provider account as Roam. Roam ignores project settings. Check for CLI project overrides before recovery. Do not resubmit.'
      : '';
  // Keep the recovery fields even on failure. The worker marks the call as failed.
  console.log(
    JSON.stringify({
      data: { ...result.structuredContent, message: result.content[0]!.text + recovery },
    }),
  );
}
