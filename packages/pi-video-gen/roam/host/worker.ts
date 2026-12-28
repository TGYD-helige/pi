import { agentTool, arr, defineFacet, int, obj, oneOf, opt, str } from '@earendil-works/pi-roam/v1';
import {
  answered,
  defineTool,
  switchedTools,
  switchesTools,
} from '@earendil-works/pi-roam/v1/worker/harness';
import { machineRunner, mediaFailureReply } from './machine.ts';
import * as media from './media-tools.ts';
import { names, Tools } from './plugin.ts';
export default defineFacet((host, self) => {
  const run = machineRunner(host);
  const commands = [
    [
      media.video_generate,
      obj({
        prompt: opt(
          obj({
            scene: opt(str()),
            visuals: str(),
            action: str(),
            effects: opt(str()),
            audio: opt(str()),
            visibleCharacters: opt(arr(str())),
          }),
        ),
        style: opt(str()),
        characters: opt(arr(obj({ id: str(), description: str() }))),
        consistency: opt(str()),
        negative: opt(str()),
        firstFrame: opt(str()),
        firstFrameSha256: opt(str()),
        lastFrame: opt(str()),
        referenceAssets: opt(
          arr(obj({ modality: oneOf('image', 'video', 'audio'), assetId: str() })),
        ),
        durationSec: opt(int()),
        aspectRatio: opt(str()),
        jobId: opt(str()),
      }),
    ],
    [
      {
        name: 'video_gen',
        description:
          'Video command: models, reload, doctor or recover <recoveryPath> (read-only). Ask the user to reset or adopt through Pi CLI. Use the dedicated tools for generate, compose and render.',
      },
      obj({ args: opt(str()) }),
    ],
    [media.video_capabilities, obj({})],
    [media.video_compose, obj({ composeSpecPath: str() })],
    [media.video_render, obj({ renderSpecPath: str(), allowDegradations: opt(arr(str())) })],
  ] as const;
  switchedTools(
    self,
    Tools,
    commands.map(([tool, parameters]) =>
      defineTool({
        name: agentTool(Tools.name, tool.name),
        description: tool.description,
        parameters,
        structuredOutputSchema: obj({}, { open: true }),
        replay: tool === media.video_capabilities ? 'safe' : 'unsafe',
        execute: async (args, api, ctx) => {
          const value = await run(api.env, { action: tool.name, args }, ctx, 3600000);
          return value.error ? mediaFailureReply(value) : answered(value);
        },
      }),
    ),
  );
  switchesTools(self, Tools, { description: 'Video Studio', names, seed: 'Video Studio' });
});
