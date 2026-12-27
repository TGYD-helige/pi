import {
  agentTool,
  arr,
  bool,
  contribute,
  defineFacet,
  int,
  obj,
  oneOf,
  opt,
  str,
  union,
} from '@earendil-works/pi-roam/v1';
import {
  answered,
  defineTool,
  switchedTools,
  switchesTools,
} from '@earendil-works/pi-roam/v1/worker/harness';
import { type TypedModelAccess, TypedModels } from '@earendil-works/pi-roam/v1/worker/providers';
import { machineRunner, mediaFailureReply } from './machine.ts';
import { image_generate } from './media-tools.ts';
import { names, studio, Tools } from './plugin.ts';
export default defineFacet((host, self) => {
  const run = machineRunner(host);
  let catalog: () => TypedModelAccess | undefined = () => undefined;
  contribute(host, studio.id('models'), (part) => {
    const current = part.registry(TypedModels);
    catalog = () => current.value;
  });
  switchedTools(self, Tools, [
    defineTool({
      name: agentTool(Tools.name, 'image_gen'),
      description:
        'List image providers and models or reload settings. Use image_generate for generation.',
      parameters: obj({ args: opt(oneOf('list', 'reload')) }),
      structuredOutputSchema: obj({}, { open: true }),
      replay: 'safe',
      execute: async (args, api, ctx) => {
        const value = await run(
          api.env,
          { command: args.args ?? 'list' },
          ctx,
          300000,
          args.args === 'reload'
            ? undefined
            : { operation: 'list', models: api.models, typed: catalog() },
        );
        return value.error ? mediaFailureReply(value) : answered(value);
      },
    }),
    defineTool({
      name: agentTool(Tools.name, image_generate.name),
      description: image_generate.description,
      parameters: obj({
        prompt: str(),
        image: opt(arr(str())),
        imageSha256: opt(str()),
        filename: opt(str()),
        outputDir: opt(str()),
        size: opt(str()),
        aspectRatio: opt(str()),
        imageSize: opt(str()),
        quality: opt(str()),
        n: opt(int({ min: 1 })),
      }),
      structuredOutputSchema: union([
        obj({
          model: str(),
          provider: str(),
          totalImages: int(),
          truncated: bool(),
          images: arr(
            obj({ path: str(), mimeType: str(), markdown: str(), revisedPrompt: opt(str()) }),
          ),
        }),
        obj({
          error: obj({ code: str(), message: str() }, { open: true }),
          errorCategory: str(),
          httpStatus: opt(int()),
          message: str(),
        }),
      ]),
      replay: 'unsafe',
      execute: async (args, api, ctx) => {
        const value = await run(api.env, args, ctx, 300000, {
          operation: 'generate',
          models: api.models,
          typed: catalog(),
        });
        return value.error ? mediaFailureReply(value) : answered(value);
      },
    }),
  ]);
  switchesTools(self, Tools, {
    description: 'Image Studio: generate and edit pictures in the working folder.',
    names,
    seed: 'Image Studio',
  });
});
