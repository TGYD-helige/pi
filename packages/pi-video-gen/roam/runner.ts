import { RoamJobs, RoamQuota } from './coordination.ts';
import { errorMessageForUser } from '../src/errors.js';
import { createVideoRuntime } from '../src/index.js';
import { lstat } from 'node:fs/promises';
type Runtime = ReturnType<typeof createVideoRuntime>;
type Input =
  | { action: 'video_generate'; args: Parameters<Runtime['runGenerate']>[0] }
  | { action: 'video_compose'; args: { composeSpecPath: string } }
  | { action: 'video_render'; args: { renderSpecPath: string; allowDegradations?: string[] } }
  | { action: 'video_capabilities' };
export async function main(input: Input, stop: AbortSignal) {
  try {
    const ctx = { cwd: process.cwd(), isProjectTrusted: () => false };
    const runtime = createVideoRuntime(undefined, new RoamJobs(), RoamQuota);
    runtime.reloadSettings(ctx);
    if (input.action === 'video_capabilities') {
      const info = runtime.capabilities();
      console.log(JSON.stringify({ data: info.structuredContent }));
      return;
    }
    const dir = await lstat(runtime.settings.outputDir ?? '.video-gen').catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (dir && !dir.isDirectory()) throw Error('Unsafe job directory');
    const signal = AbortSignal.any([stop, AbortSignal.timeout(3585000)]);
    const result =
      input.action === 'video_generate'
        ? await runtime.runGenerate(input.args, ctx, signal)
        : input.action === 'video_compose'
          ? await runtime.runComposeTool(input.args, ctx, signal)
          : await runtime.runRenderTool(input.args, ctx, signal);
    const message = result.content[0]!.text;
    if (result.isError)
      console.log(JSON.stringify({ error: '[' + input.action + '_failed] ' + message }));
    else console.log(JSON.stringify({ data: { ...result.structuredContent, message } }));
  } catch (error) {
    console.log(
      JSON.stringify({
        error: '[' + input.action + '_failed] ' + errorMessageForUser(error).slice(0, 2048),
      }),
    );
  }
}
