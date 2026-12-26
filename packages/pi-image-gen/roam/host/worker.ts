import { agentTool, arr, bool, defineFacet, int, obj, opt, str } from '@earendil-works/pi-roam/v1';
import {
  answered,
  defineTool,
  switchedTools,
  switchesTools,
} from '@earendil-works/pi-roam/v1/worker/harness';
import { machineRunner } from './machine.ts';
import { image_generate } from './media-tools.ts';
import { names, Tools } from './plugin.ts';
export default defineFacet((host, self) => {
  const run = machineRunner(host);
  switchedTools(self, Tools, [
    defineTool({
      name: agentTool(Tools.name, image_generate.name),
      description: image_generate.description,
      parameters: obj({
        prompt: str(),
        image: opt(arr(str(), { max: 16 })),
        filename: opt(str()),
        outputDir: opt(str()),
        size: opt(str()),
        aspectRatio: opt(str()),
        imageSize: opt(str()),
        quality: opt(str()),
        n: opt(int({ min: 1 })),
      }),
      structuredOutputSchema: obj({
        model: str(),
        provider: str(),
        totalImages: int(),
        truncated: bool(),
        images: arr(
          obj({ path: str(), mimeType: str(), markdown: str(), revisedPrompt: opt(str()) }),
        ),
      }),
      replay: 'unsafe',
      execute: async (args, api, ctx) => answered(await run(api.env, args, ctx, 300000)),
    }),
  ]);
  switchesTools(self, Tools, {
    description: 'Image Studio: generate and edit pictures in the working folder.',
    names,
    seed: 'Image Studio',
  });
});
