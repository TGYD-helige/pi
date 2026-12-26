import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export async function checkMem0({
  harness,
  ctx,
  call,
  respond,
  settings,
  save,
  agent,
  native,
  recalls,
}) {
  settings['pi-memory-mem0'] = {
    ...settings['pi-memory-mem0'],
    toolEnabled: false,
    autoRecall: false,
    autoCapture: false,
  };
  save();
  await harness.restart(ctx);
  const prior = recalls();
  respond('return await tools.pi_memory_mem0__tools__mem0({args:"search fixture"})');
  assert.equal((await harness.ask('disabled search', ctx)).status, 'done');
  assert.equal(recalls(), prior, 'A disabled memory tool cannot be reached through a command');
  assert.match(harness.results().at(-1).text, /tool_disabled/);
  // Run the packed embedded provider against an offline mem0ai dependency
  // that only returns a result after both Work provider routes are correct.
  const oss = join(native, 'mem0ai');
  mkdirSync(oss, { recursive: true });
  writeFileSync(
    join(oss, 'package.json'),
    JSON.stringify({ type: 'module', exports: { './oss': './oss.js' } }),
  );
  writeFileSync(
    join(oss, 'oss.js'),
    `
      export class Memory {
        constructor({llm,embedder}) {
          for (const route of [llm,embedder]) {
            if (!process.env.FIXTURE_WORK_TOKEN || route.provider !== 'openai' || route.config.baseURL !== 'http://127.0.0.1:1/v1' ||
                route.config.apiKey !== process.env.FIXTURE_WORK_TOKEN) throw Error('Missing Work provider');
          }
        }
        async getAll(){return []}
        async search(){return [{id:'work',memory:'Embedded Work provider verified'}]}
      }
    `,
  );
  writeFileSync(join(agent, 'models.json'), '{');
  settings['pi-memory-mem0'] = {
    mode: 'embedded',
    memoryMode: 'active',
    oss: {
      disableHistory: true,
      embedder: { provider: 'fixture' },
      llm: { provider: 'fixture' },
    },
  };
  save();
  await harness.restart(ctx);
  const searchEmbedded = () =>
    call('pi_memory_mem0__tools__mem0_memory', { action: 'search', query: 'fixture' });
  assert((await searchEmbedded()).error, 'Broken provider configuration must fail');
  writeFileSync(
    join(agent, 'models.json'),
    JSON.stringify({
      providers: {
        fixture: {
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:1/v1',
          apiKey: '$FIXTURE_WORK_TOKEN',
        },
      },
    }),
  );
  // Repair in place. Neither the worker nor the conversation is restarted.
  const retryDeadline = AbortSignal.timeout(8000);
  let embedded = await searchEmbedded();
  while (embedded.error && !retryDeadline.aborted) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    embedded = await searchEmbedded();
  }
  assert.match(JSON.stringify(embedded), /Embedded Work provider verified/);
  assert.deepEqual(harness.errors, []);
}
