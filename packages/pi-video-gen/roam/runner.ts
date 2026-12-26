import { lstat } from 'node:fs/promises';
import { withAgentToolErrors } from '@amaster.ai/pi-shared';
import { VideoGenError } from '../src/errors.js';
import { createVideoRuntime } from '../src/index.js';
import { RoamQuota } from './coordination.ts';

type Runtime = ReturnType<typeof createVideoRuntime>;
type Input =
  | { action: 'video_generate'; args: Parameters<Runtime['runGenerate']>[0] }
  | { action: 'video_compose'; args: { composeSpecPath: string } }
  | { action: 'video_render'; args: { renderSpecPath: string; allowDegradations?: string[] } }
  | { action: 'video_capabilities' };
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
        if (input.action === 'video_capabilities') return runtime.capabilities();
        const dir = await lstat(runtime.settings.outputDir ?? '.video-gen').catch((e) => {
          if (e.code !== 'ENOENT') throw e;
        });
        if (dir && !dir.isDirectory()) throw Error('Unsafe job directory');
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
