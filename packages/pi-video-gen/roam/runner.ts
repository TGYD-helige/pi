import { lstat } from 'node:fs/promises';
import { withAgentToolErrors } from '@amaster.ai/pi-shared';
import { createVideoRuntime } from '../src/index.js';
import { RoamJobs, RoamQuota } from './coordination.ts';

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
        const ctx = { cwd: process.cwd(), isProjectTrusted: () => false };
        const runtime = createVideoRuntime(undefined, new RoamJobs(), RoamQuota);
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
  // Keep the recovery fields even on failure. The worker marks the call as failed.
  console.log(
    JSON.stringify({ data: { ...result.structuredContent, message: result.content[0]!.text } }),
  );
}
