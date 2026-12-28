// Run both model turns against the Stage C gateway using the Roam Agent's own context.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fullMatrix } from '../.github/scripts/integration-matrix.mjs';
import { completeModelRequest } from '../packages/shared/dist/models.js';

export async function liveCase(id, gateway, runtime) {
  const { ModelRuntime } = await import(
    '../packages/pi-goal/node_modules/@earendil-works/pi-coding-agent/dist/index.js'
  );
  const { agent, ctx, harness } = runtime;
  const { apiKey, baseUrl, model } = gateway;
  assert(apiKey && baseUrl && model, 'Missing integration gateway configuration');
  const image = id === 'pi-image-gen';
  const tool = image ? 'image_generate' : 'web_search';
  const field = image ? 'prompt' : 'query';
  const scenario = fullMatrix.find(
    (entry) => entry.extension === id && entry.provider === (image ? undefined : 'dashscope'),
  );
  const models = await ModelRuntime.create({ refreshOnCreate: false });
  try {
    models.registerProvider('integration', {
      baseUrl,
      apiKey,
      api: 'openai-responses',
      authHeader: true,
      models: [
        {
          id: model,
          name: model,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          reasoning: true,
          input: ['text'],
          contextWindow: 1000000,
          maxTokens: 131072,
        },
      ],
    });
    const settings = image
      ? {
          defaultModel: 'ci-gateway/qwen-image-2.0',
          customProviders: { 'ci-gateway': { api: 'openai', baseUrl, apiKey } },
        }
      : {
          search: { provider: 'dashscope' },
          providers: { dashscope: { baseUrl, apiKey, model: 'qwen3.8-flash' } },
        };
    writeFileSync(join(agent, 'settings.json'), JSON.stringify({ [id]: settings }), {
      mode: 0o600,
    });
    const target = 'tools.' + id.replaceAll('-', '_') + '__tools__' + tool;
    const request = (input) =>
      completeModelRequest(
        models,
        models.getModel('integration', model),
        input,
        { signal: AbortSignal.timeout(90000) },
        {},
      );
    const code =
      'return await ' +
      target +
      '({ "' +
      field +
      '": "' +
      (image ? 'a solid red square' : 'Qwen3.8 Max model release') +
      '" })';
    // Only execute the requested call. Do not execute arbitrary model-generated code.
    harness.respond([
      async (input) => {
        const answer = await request(input);
        assert.equal(answer.stopReason, 'toolUse');
        const calls = answer.content.filter((part) => part.type === 'toolCall');
        assert.deepEqual(
          calls.map((call) => call.name),
          ['codemode'],
        );
        const normalize = (text) => text.replace(/\s+|;$/g, '').replaceAll("'", '"');
        assert(
          normalize(calls[0].arguments.code) === normalize(code),
          'Unexpected gateway tool arguments',
        );
        calls[0].arguments.code = code;
        return answer;
      },
      async (input) => {
        assert.equal(input.messages.at(-1).role, 'toolResult');
        const answer = await request(input);
        assert.equal(answer.stopReason, 'stop');
        return answer;
      },
    ]);
    const prompt =
      scenario.prompt +
      ' Use codemode once with exactly this code, then reply in plain text: ' +
      code;
    assert.equal((await harness.ask(prompt, ctx)).status, 'done');
    const [execution] = harness.results();
    assert.equal(execution.tool, 'codemode');
    assert.equal(execution.isError, false);
    const result = JSON.parse(execution.text.split('Output:\n').at(-1));
    assert(!result.error, tool + ' failed');
    if (image) {
      assert(result.images?.length);
      assert(readFileSync(result.images[0].path).length > 0);
    } else {
      assert(
        result.results?.some((item) => /^https?:\/\//.test(item.url)),
        'Expected a source URL',
      );
    }
    console.log('Verified gateway tool call and Work result for', tool);
  } finally {
    await models.dispose();
  }
}
