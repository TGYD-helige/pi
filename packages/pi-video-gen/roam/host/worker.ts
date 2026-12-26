import { agentTool, defineFacet, obj, str, arr, opt, int, oneOf } from '@earendil-works/pi-roam/v1';
import {
  answered,
  defineTool,
  switchedTools,
  switchesTools,
} from '@earendil-works/pi-roam/v1/worker/harness';
import { Tools, names } from './plugin.ts';
import * as media from './media-tools.ts';
import { machineRunner } from './machine.ts';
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
        lastFrame: opt(str()),
        referenceImages: opt(arr(str())),
        referenceAssets: opt(
          arr(obj({ modality: oneOf('image', 'video', 'audio'), assetId: str() })),
        ),
        durationSec: opt(int()),
        aspectRatio: opt(str()),
        jobId: opt(str()),
      }),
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
        execute: async (args, api, ctx) =>
          answered(await run(api.env, { action: tool.name, args }, ctx, 3600000)),
      }),
    ),
  );
  switchesTools(self, Tools, { description: 'Video Studio', names, seed: 'Video Studio' });
});
