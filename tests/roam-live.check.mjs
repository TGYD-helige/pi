import { setTimeout as delay } from 'node:timers/promises';
import { phoenixApiBase } from '../.github/scripts/telemetry-phoenix-verify.mjs';
import { readBodyCapped } from '../.github/scripts/telemetry-langfuse-verify.mjs';
import JSON5 from 'json5';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fullMatrix } from '../.github/scripts/integration-matrix.mjs';
import { prepare } from './roam-extensions.check.mjs';

const variant = process.argv[6] || '';
const provider = 'deepseek-integration';
const probe =
  'ci-langfuse-probe-' +
  process.env.GITHUB_RUN_ID +
  '-' +
  process.env.GITHUB_RUN_ATTEMPT +
  '-' +
  (variant || 'basic');

const runId = crypto.randomUUID();
function userId(id) {
  return 'roam-' + id + '-' + runId;
}

export function prepareLive(id, env, { agent, home, work }) {
  const {
    PI_INTEGRATION_API_KEY: apiKey,
    PI_INTEGRATION_BASE_URL: baseUrl,
    PI_INTEGRATION_MODEL: model,
    PHOENIX_COLLECTOR_ENDPOINT: endpoint,
    PHOENIX_API_KEY: key,
    PHOENIX_PROJECT_NAME: projectName,
  } = env;
  assert(endpoint && key && projectName, 'Missing Phoenix configuration');
  assert(apiKey && baseUrl && model, 'Missing gateway configuration');
  const telemetry = {
    serviceName: 'pi-roam-ci',
    userId: userId(id),
    includeLlmStream: true,
    includePayloads: variant !== 'redacted',
    phoenix: { enabled: true, endpoint, apiKey: key, projectName, flushAt: 1 },
  };
  const settings = { 'pi-telemetry': telemetry };
  if (['pi-computer-use', 'pi-browser-use'].includes(id)) prepare(id, home, agent);
  switch (id) {
    case 'pi-browser-use':
      assert(env.BROWSERLESS_TOKEN);
      settings[id] = {
        sessionMode: 'existing',
        wsEndpoint: 'wss://production-sfo.browserless.io/chrome?token=' + env.BROWSERLESS_TOKEN,
      };
      break;
    case 'pi-teamwork':
      assert(env.PI_INTEGRATION_MULTICA_TOKEN);
      // Work has a fresh HOME, so authenticate there before the plugin starts its daemon.
      assert.equal(
        spawnSync('multica', ['login', '--token', env.PI_INTEGRATION_MULTICA_TOKEN], {
          stdio: 'ignore',
          timeout: 30000,
        }).status,
        0,
        'Multica login failed',
      );
      settings[id] = {
        provider: 'multica',
        multica: {
          serverUrl: 'https://multica.ai',
          token: env.PI_INTEGRATION_MULTICA_TOKEN,
          autoInstall: true,
        },
      };
      break;
    case 'pi-memory-mem0': {
      // dotenv's startup banner would corrupt the Work process's JSON stdout.
      process.env.DOTENV_CONFIG_QUIET = 'true';
      const modules = join(home, '.pi/roam-packages/node_modules');
      mkdirSync(modules, { recursive: true });
      symlinkSync(
        resolve('packages/pi-memory-mem0/node_modules/mem0ai'),
        join(modules, 'mem0ai'),
        'dir',
      );
      settings[id] = {
        mode: 'open-source',
        memoryMode: 'hybrid',
        userId: 'ci-integration',
        oss: {
          vectorStore: { provider: 'memory', config: { dbPath: join(home, 'vectors.db') } },
          historyDbPath: join(home, 'history.db'),
          embedder: { provider, config: { model: 'text-embedding-v4' } },
          llm: { provider, config: { model } },
        },
      };
      break;
    }
    case 'pi-telemetry':
      mkdirSync(join(work, '.github/scripts'), { recursive: true });
      copyFileSync(
        '.github/scripts/telemetry-subagent.sh',
        join(work, '.github/scripts/telemetry-subagent.sh'),
      );
      Object.assign(process.env, { TELEMETRY_CODEWORD: probe, PI_INTEGRATION_MODEL: model });
      break;
    case 'pi-image-gen':
      settings[id] = {
        defaultModel: 'ci-gateway/qwen-image-2.0',
        customProviders: { 'ci-gateway': { api: 'openai', baseUrl, apiKey } },
      };
      break;
    case 'pi-web-access':
      if (variant === 'dashscope')
        settings[id] = {
          search: { provider: variant },
          providers: { dashscope: { baseUrl, apiKey, model: 'qwen3.8-flash' } },
        };
      if (variant === 'unsplash') {
        assert(env.UNSPLASH_TOKEN);
        settings[id] = {
          imageSearch: { provider: variant },
          providers: { unsplash: { apiKey: env.UNSPLASH_TOKEN } },
        };
      }
      if (variant === 'firecrawl') {
        assert(env.FIRECRAWL_API_KEY);
        settings[id] = {
          search: { provider: variant },
          fetch: { provider: variant },
          providers: { firecrawl: { apiKey: env.FIRECRAWL_API_KEY } },
        };
      }
  }
  if (['pi-telemetry', 'pi-memory-mem0'].includes(id))
    writeFileSync(
      join(agent, 'models.json'),
      JSON.stringify({
        providers: {
          [provider]: {
            api: env.PI_INTEGRATION_API || 'openai-responses',
            baseUrl,
            apiKey,
            authHeader: true,
            models: [{ id: model, reasoning: true }],
          },
        },
      }),
      { mode: 0o600 },
    );
  writeFileSync(join(agent, 'settings.json'), JSON.stringify(settings), { mode: 0o600 });
}

function expectedTools(task) {
  switch (task.extension) {
    case 'pi-browser-use':
      return task.scenario === 'screenshot'
        ? ['browser_list_pages', 'browser_take_screenshot']
        : [
            'browser_list_pages',
            'browser_navigate_page',
            'browser_take_snapshot',
            'browser_tools',
            'browser_list_network_requests',
          ];
    case 'pi-computer-use':
      return ['computer_use_tools', task.assert_tool];
    case 'pi-memory-mem0':
      return ['mem0_memory', 'mem0_memory'];
    case 'pi-telemetry':
      return task.scenario ? ['bash'] : ['bash', 'bash'];
    default:
      return task.tools?.split(',') ?? [];
  }
}
// Only the requested literal call is accepted. Never evaluate the model's script.
export function toolArguments(code, target, check = assert) {
  check(typeof code === 'string' && code.trim(), 'missing codemode code');
  const match = /^\s*(?:return\s+)?(?:await\s+)?([\w.]+)\s*\(\s*(\{[\s\S]*\})?\s*\)\s*;?\s*$/.exec(code);
  if (!match) {
    const presence = code.includes(target) ? 'target present' : 'target absent';
    check(false, 'expected a single literal call to ' + target + ' (' + presence + ')');
  }
  check(match[1] === target, 'wrong target, expected ' + target);
  try {
    return JSON5.parse(match[2] || '{}');
  } catch {
    check(false, 'invalid JSON arguments for ' + target);
  }
}

// Roam folds callback failures into model_error. Never log the raw detail:
// it may contain gateway bodies, prompts or assertion diffs with tool arguments.
function gatewayFailure(detail, statusCode) {
  if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600) return 'HTTP ' + statusCode;
  const text = typeof detail === 'string' ? detail.slice(0, 512) : '';
  const status = /^(?:HTTP(?:\/\d(?:\.\d)?)?\s+)?([45]\d\d)\b/i.exec(text);
  if (status) return 'HTTP ' + status[1];
  const code = /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT)\b/.exec(text);
  if (code) return code[1];
  if (/timed? ?out|deadline exceeded/i.test(text)) return 'timeout';
  if (/rate[ _-]?limit/i.test(text)) return 'rate limited';
  if (/aborted/i.test(text)) return 'aborted';
  return 'no safe gateway detail';
}

function validateCall(task, tool, call, index, prompt, check) {
  if (tool === 'bash') {
    const commands = prompt.match(
      /(?:echo ci-langfuse-probe[\w-]* (?:parent|redacted)|bash \.github\/scripts\/telemetry-subagent\.sh(?: hierarchy)?)/g,
    );
    check(call.name === tool, 'expected direct ' + tool + ' call');
    check(call.arguments?.command === commands?.[index] && commands?.[index], 'Unexpected bash command');
    call.arguments = { command: commands[index] };
    return;
  }
  if (tool === 'write') {
    check(call.name === tool, 'expected direct ' + tool + ' call');
    check(call.arguments?.path === '/tmp/pi-goal-ci.txt', 'unexpected write path');
    check(call.arguments.content?.trim?.() === task.assert_pattern, 'unexpected write content');
    return;
  }
  check(call.name === 'codemode', 'expected a codemode call');
  const target = 'tools.' + task.extension.replaceAll('-', '_') + '__tools__' + tool;
  const args = toolArguments(call.arguments?.code, target, check);
  if (tool === 'image_generate' || task.provider === 'dashscope') {
    const field = tool === 'image_generate' ? 'prompt' : 'query';
    check(Object.hasOwn(args, field), 'missing ' + field);
    check(Object.keys(args).length === 1, 'unexpected extra arguments alongside ' + field);
    check(args[field] === task.prompt.split("'")[1], 'unexpected ' + field + ' value');
  } else {
    if (tool === 'browser_navigate_page')
      check(args.url?.replace?.(/\/$/, '') === 'https://example.com', 'unexpected navigation URL');
    if (tool === 'web_fetch')
      check(args.url?.replace?.(/\/$/, '') === 'https://docs.firecrawl.dev', 'unexpected fetch URL');
  }
  call.arguments = { code: 'return await ' + target + '(' + JSON.stringify(args) + ')' };
}

export async function liveCase(id, env, runtime, callTool) {
  const { work, harness, ctx, api } = runtime;
  const smoke = variant === 'smoke';
  const task = smoke
    ? { prompt: 'Reply with the single word READY and nothing else.' }
    : fullMatrix.find(
        (row) =>
          row.extension === id &&
          (row.scenario || row.provider || '') === variant &&
          variant !== 'session',
      );
  assert(task, 'Missing CLI integration scenario');
  if (id === 'pi-video-gen') {
    const job = join(work, '.video-gen', 'preview-promo');
    mkdirSync(job, { recursive: true });
    const composeSpecPath = join(job, 'timeline-input.json');
    const image = join(work, 'preview.png');
    copyFileSync('packages/pi-video-gen/preview.png', image);
    writeFileSync(
      composeSpecPath,
      JSON.stringify({
        title: 'Pi Video Gen preview promo',
        output: { resolution: '1280x720', fps: 25, codec: 'mpeg4' },
        bgm: null,
        segments: [{ id: 'preview', image, durationSec: 3, motion: 'kenburns-in' }],
      }),
    );
    const result = await callTool(runtime, 'pi_video_gen', 'video_compose', { composeSpecPath });
    assert(!result.error && result.finalVideoPath, 'Missing composed video');
    assert(statSync(result.finalVideoPath).size);
    assert(result.qcFrames.length && result.qcFrames.every((path) => statSync(path).size));
    console.log('Promo video ready:', result.finalVideoPath);
    return;
  }
  const { completeModelRequest } = await import('../packages/shared/dist/models.js');
  const { ModelRuntime } = await import(
    '../packages/pi-goal/node_modules/@earendil-works/pi-coding-agent/dist/index.js'
  );
  const {
    PI_INTEGRATION_API_KEY: apiKey,
    PI_INTEGRATION_BASE_URL: baseUrl,
    PI_INTEGRATION_MODEL: model,
  } = env;
  const models = await ModelRuntime.create({ refreshOnCreate: false });
  try {
    models.registerProvider('integration', {
      baseUrl,
      apiKey,
      api: env.PI_INTEGRATION_API || 'openai-responses',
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
    const prompt = task.prompt.replaceAll('ci-langfuse-probe', probe);
    const expected = expectedTools(task);
    const direct = smoke || id === 'pi-telemetry' || id === 'pi-goal';
    const replies = [];
    const { fauxAssistantMessage, fauxToolCall } = await api('src/api/v1/worker');
    const namespace = id.replaceAll('-', '_') + '__tools';
    const command = (code) =>
      fauxAssistantMessage([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' });
    if (!direct)
      replies.push(
        command(
          'return api(' +
            [...new Set(expected)].map((tool) => JSON.stringify(namespace + '__' + tool)).join(',') +
            ')',
        ),
      );
    // Nested requests must use the model granted to Work and the same gateway callback.
    if (id === 'pi-goal' || variant === 'firecrawl') {
      const path = join(runtime.agent, 'settings.json');
      const settings = JSON.parse(readFileSync(path));
      const model = { provider: runtime.provider, model: runtime.model };
      if (id === 'pi-goal') settings[id] = { model, maxIterations: 1, requireConfirmForDerived: false };
      else settings[id].fetch.summary = model;
      writeFileSync(path, JSON.stringify(settings));
    }
    if (id === 'pi-goal') {
      replies.push(
        command('return await tools.pi_goal__tools__goal(' + JSON.stringify({ args: prompt }) + ')'),
      );
    }
    let step = 'tool discovery';
    let failure;
    let httpStatus;
    let summaryFailure;
    function check(condition, message) {
      if (condition) return;
      failure = message;
      assert.fail(message);
    }
    const request = async (input, options, label) => {
      step = label;
      failure = undefined;
      httpStatus = undefined;
      const answer = await completeModelRequest(
        models,
        models.getModel('integration', model),
        input,
        {
          signal: AbortSignal.any([AbortSignal.timeout(90000), options.signal].filter(Boolean)),
          onPayload: options.onPayload,
          onResponse(response, responseModel) {
            httpStatus = response.status;
            return options.onResponse?.(response, responseModel);
          },
          ...(smoke ? { reasoning: 'xhigh' } : {}),
        },
        {},
      );
      if (answer.stopReason === 'error' || answer.stopReason === 'aborted')
        failure = 'gateway ' + answer.stopReason + ': ' + gatewayFailure(answer.errorMessage, httpStatus);
      return answer;
    };
    let finalText;
    for (let i = 0; i <= expected.length; i++) {
      if (expected[i - 1] === 'web_fetch')
        replies.push(async (input, options) => {
          const answer = await request(input, options, 'web_fetch summary');
          // Work can deliver a failed summary as a tool result in the next step.
          if (failure) summaryFailure = 'web_fetch summary: ' + failure;
          return answer;
        });
      replies.push(async (input, options) => {
        const tool = expected[i];
        step = tool || 'final response';
        failure = undefined;
        httpStatus = undefined;
        const last = input.messages.at(-1);
        if (!direct && i === 0)
          check(
            last.content.some((part) => part.text?.includes('tools.' + namespace + '__' + tool + '(')),
            'Missing ' + tool,
          );
        if (i > 0 || !direct)
          check(last.role === 'toolResult' && !last.isError, 'Missing or failed Work tool result');
        const instruction = direct
          ? 'Use the requested direct tool. Next tool: ' + tool + '.'
          : 'Call codemode exactly once for the current step only. Wait for the result before any later step. ' +
            'Set code to this one statement, replacing <arguments> with a literal JSON object. ' +
            'No variables, additional calls, result processing, or Markdown.\n' +
            `return await tools.${namespace}__${tool}(<arguments>)`;
        console.log('Requesting', tool || 'final response');
        const answer = await request(
          {
            // Pi supplies normalized tool definitions on system messages, including mid-turn updates.
            messages: input.messages.map((message) =>
              message.role === 'system'
                ? {
                    ...message,
                    // The default codemode description encourages processing results inside the script.
                    toolsAdded: message.toolsAdded
                      ?.filter((t) => tool && t.name === (direct ? tool : 'codemode'))
                      .map((t) => direct ? t : { ...t, description: instruction }),
                  }
                : message,
            ),
            systemPrompt: tool
              ? instruction
              : 'All steps complete. Reply in plain text without tool calls.',
          },
          options,
          step,
        );
        const expectedStop = tool ? 'toolUse' : 'stop';
        const stop = ['stop', 'toolUse', 'length', 'pending', 'deferred'].includes(answer.stopReason)
          ? answer.stopReason : 'unknown';
        check(answer.stopReason === expectedStop, failure || 'expected ' + expectedStop + ', got ' + stop);
        if (tool) {
          const calls = answer.content.filter((part) => part.type === 'toolCall');
          check(calls.length === 1, `expected 1 tool call, got ${calls.length}`);
          validateCall(task, tool, calls[0], i, prompt, check);
        } else {
          finalText = answer.content
            .filter((p) => p.type === 'text')
            .map((p) => p.text)
            .join('')
            .trim();
        }
        // The harness rewrites model to its fixture ID. Keep the gateway's actual model for Phoenix.
        answer.responseModel ??= answer.model;
        return answer;
      });
    }
    let evaluated = false;
    if (id === 'pi-goal')
      replies.push(async (input, options) => {
        const evaluation = await request(input, options, 'goal evaluation');
        evaluation.responseModel ??= evaluation.model;
        evaluated = evaluation.stopReason === 'stop';
        return evaluation;
      });
    harness.respond(replies);
    const start = new Date(Date.now() - 5000).toISOString();
    const done = await harness.ask(prompt, ctx);
    assert.equal(
      done.status,
      'done',
      [id, variant, step].filter(Boolean).join(' ') + ': ' + done.reason + ' — ' +
        (failure || gatewayFailure(done.detail, httpStatus)) +
        (summaryFailure && step !== 'web_fetch summary' ? ' — ' + summaryFailure : ''),
    );
    const { durable } = await harness.harness(ctx);
    await (await durable.root(ctx)).waitForIdle(ctx);

    assert(finalText, 'Missing final answer');
    const results = harness.results().slice(direct && id !== 'pi-goal' ? 0 : 1);
    assert.equal(results.length, expected.length);
    for (const [i, execution] of results.entries()) {
      const tool = expected[i];
      assert.equal(execution.tool, direct ? tool : 'codemode');
      const diagnostic = tool === 'web_fetch' && summaryFailure ? summaryFailure : tool;
      assert.equal(execution.isError, false, diagnostic);
      if (direct) continue;
      const result = JSON.parse(execution.text.split('Output:\n').at(-1));
      assert(!result.error || task.allow_tool_error, diagnostic + ' failed: ' + result.error?.code);
      if (tool === 'image_generate') assert(statSync(result.images[0].path).size);
      if (tool === 'web_search')
        assert(
          result.results?.some((item) => /^https?:\/\//.test(item.url)) || result.answer?.trim(),
          'Missing search result',
        );
      if (tool === task.assert_tool) {
        const text = JSON.stringify(result);
        if (task.provider)
          assert(text.toLowerCase().includes(task.provider), 'Missing provider ' + task.provider);
        else if (tool === 'browser_take_screenshot')
          assert(/image\/|\.png|\.jpe?g/i.test(text), 'Missing screenshot');
        else
          assert(
            new RegExp(task.assert_tool_pattern || task.assert_pattern, 'i').test(text),
            'Missing expected ' + tool + ' result',
          );
      }
    }
    if (smoke) checkSmoke(finalText);
    else if (id === 'pi-goal') {
      assert(evaluated, 'Goal was not evaluated');
      assert.equal(readFileSync('/tmp/pi-goal-ci.txt', 'utf8').trim(), task.assert_pattern);
    } else if (!task.allow_tool_error)
      assert(
        new RegExp(task.assert_pattern, 'i').test(
          finalText + '\n' + results.map((r) => r.text).join('\n'),
        ),
        'Missing expected output for ' + id,
      );
    await verifyPhoenix(userId(id), env, start, expected, variant === 'redacted' ? probe : undefined);
    console.log('Verified Roam gateway task', id, variant, expected);
  } finally {
    await models.dispose();
  }
}

export function checkSmoke(text) {
  assert(text === 'READY', 'Expected only READY');
}

export function checkSpans(spans, tools, redactedProbe) {
  if (redactedProbe) {
    for (const { name, attributes } of spans) {
      assert(!name.includes(redactedProbe), 'Phoenix span name contains the probe');
      assert(
        !('input.value' in attributes || 'output.value' in attributes),
        'Phoenix received payloads',
      );
    }
  }
  const names = spans.map((s) => s.attributes['tool.name']);
  for (const tool of tools) {
    const index = names.findIndex((name) => name === tool || name?.endsWith('__' + tool));
    if (index < 0) return false;
    names.splice(index, 1);
  }
  return true;
}

// Roam assigns trace IDs. Find this job by its unique user ID, then query just that trace.
export async function verifyPhoenix(user, env, start, tools, redactedProbe) {
  const origin = phoenixApiBase(env.PHOENIX_COLLECTOR_ENDPOINT);
  const url = new URL(
    origin + '/v1/projects/' + encodeURIComponent(env.PHOENIX_PROJECT_NAME) + '/spans',
  );
  const signal = AbortSignal.timeout(60000);
  let trace;
  let cursor;
  while (!signal.aborted) {
    if (!cursor) await delay(1500, undefined, { signal });
    url.search = new URLSearchParams({
      limit: '100',
      ...(cursor ? { cursor } : {}),
      order: 'desc',
      ...(trace ? { trace_id: trace } : { start_time: start }),
    });
    cursor = undefined;
    const response = await fetch(url, {
      headers: { authorization: 'Bearer ' + env.PHOENIX_API_KEY },
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    }).catch(() => undefined);
    if (!response) continue;
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel();
      continue;
    }
    assert(response.ok, 'Phoenix query failed: ' + response.status);
    const { data, next_cursor } = JSON.parse(await readBodyCapped(response, 32 * 1024 * 1024));
    const spans = data.filter((s) => s.attributes?.['user.id'] === user);
    trace ??= spans.find((s) => s.attributes['session.id']?.startsWith('roam-'))?.context?.trace_id;
    if (!trace) {
      cursor = next_cursor;
      continue;
    }
    const same = spans.filter((s) => s.context?.trace_id === trace);
    if (!same.some((s) => s.name === 'chat-turn' && s.status_code === 'OK')) continue;
    if (!same.some((s) => s.attributes['llm.model_name'] && s.attributes['llm.model_name'] !== 'faux-1'))
      continue;
    if (!checkSpans(same, tools, redactedProbe)) continue;
    console.log('Verified Phoenix trace', trace);
    return;
  }
  assert.fail('Missing completed Roam trace in Phoenix');
}
