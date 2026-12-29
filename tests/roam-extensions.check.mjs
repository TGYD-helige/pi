// Additional single-package scenarios for the same packed Work harness as roam-local.mjs.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

export function prepare(id, home, agent) {
  const settings = (config) =>
    writeFileSync(join(agent, 'settings.json'), JSON.stringify({ [id]: config }));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  process.env.PATH = bin + delimiter + process.env.PATH;
  switch (id) {
    case 'pi-dingtalk':
    case 'pi-wecom': {
      const ding = id === 'pi-dingtalk';
      const exe = ding ? 'dws' : 'wecom-cli';
      const dir = join(home, 'node_modules', ding ? 'dingtalk-workspace-cli' : '@wecom/cli');
      const skill = join(dir, ding ? 'skills/multi' : 'skills', exe + '-fixture');
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, 'SKILL.md'), '---\ndescription: Fixture skill\n---\n');
      writeFileSync(
        join(dir, exe),
        `#!/bin/sh
case "$*" in
  "auth login --yes")
    test "$DWS_CLIENT_ID" = fixture && test "$DWS_CLIENT_SECRET" = fixture || exit 1
    touch "$HOME/dws-login" ;;
  "auth show --status") touch "$HOME/wecom-status"; echo authorized ;;
  *) echo 1.0.0 ;;
esac
`,
        { mode: 0o700 },
      );
      symlinkSync(join(dir, exe), join(bin, exe));
      settings(
        ding
          ? { clientId: 'fixture', clientSecret: 'fixture' }
          : { botId: 'fixture', botSecret: 'fixture' },
      );
      break;
    }
    case 'pi-teamwork':
      settings({ enabled: true, multica: { token: 'fixture' } });
      writeFileSync(
        join(bin, 'multica'),
        `#!/bin/sh
case "$1 $2" in
  "issue get") echo '{"id":"PI-17","title":"Check parity","status":"todo"}' ;;
  "daemon start"|"login --token"|"--version ") echo ok ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o700 },
      );
      break;
    case 'pi-browser-use':
    case 'pi-computer-use': {
      // Work resolves native dependencies independently from the CLI installation.
      const target =
        process.platform === 'darwin' ? 'darwin-universal' : process.platform + '-' + process.arch;
      const dependency =
        id === 'pi-browser-use'
          ? 'chrome-devtools-mcp'
          : '@amaster.ai/pi-computer-use-cua-driver-' + target;
      const modules = join(home, '.pi/roam-packages/node_modules');
      mkdirSync(join(modules, '@amaster.ai'), { recursive: true });
      symlinkSync(resolve('packages', id, 'node_modules', dependency), join(modules, dependency), 'junction');
      break;
    }
  }
}

export async function checkExtension(id, runtime, callTool, checkCli) {
  const { home, agent, api, ctx, harness, plugin, provider, model } = runtime;
  const settings = (config) =>
    writeFileSync(join(agent, 'settings.json'), JSON.stringify({ [id]: config }));
  const { fauxAssistantMessage, fauxText } = await api('src/api/v1/worker');
  const call = (name, args) => callTool(runtime, id.replaceAll('-', '_'), name, args);
  switch (id) {
    case 'pi-dingtalk':
    case 'pi-wecom': {
      const ding = id === 'pi-dingtalk';
      const exe = ding ? 'dws' : 'wecom-cli';
      let prompt;
      harness.respond([
        (input) => {
          prompt = JSON.stringify(input.messages);
          return fauxAssistantMessage([fauxText('ok')]);
        },
      ]);
      assert.equal((await harness.ask('Check skills', ctx)).status, 'done');
      assert(existsSync(join(home, ding ? 'dws-login' : 'wecom-status')), 'Missing auth check');
      assert(prompt.includes(exe + '-fixture/SKILL.md'), 'Missing skill');
      break;
    }
    case 'pi-goal': {
      settings({ model: { provider, model } });
      const { fauxToolCall } = await api('src/api/v1/worker');
      const steps = [];
      const reply = (text) => (input) => {
        steps.push(input.messages.at(-1));
        return fauxAssistantMessage([fauxText(text)]);
      };
      const code = 'return await tools.pi_goal__tools__goal({args:"Report READY"})';
      const rounds = [
        reply('Working'),
        reply('{"ok":false,"reason":"READY missing"}'),
        reply('READY'),
        reply('{"ok":true,"reason":"Reported READY"}'),
        reply('Unexpected extra turn'),
      ];
      harness.respond([
        fauxAssistantMessage([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' }),
        ...rounds,
      ]);
      assert.equal((await harness.ask('Start goal', ctx)).status, 'done');
      assert.equal(steps[0].role, 'toolResult');
      assert.equal(steps[0].isError, false);
      const followUp = steps[2].content;
      assert.match(followUp, /not yet met: "Report READY". READY missing/);
      checkRounds();

      // CLI exposes /goal as a command, not a model tool.
      settings({ model: { provider: 'faux', model: 'faux-1' } });
      steps.length = 0;
      await checkCli(id, undefined, plugin, agent, async (_, __, { session, scripted }) => {
        scripted.setResponses(rounds);
        const settled = Promise.withResolvers();
        const unsubscribe = session.subscribe((event) => {
          if (event.type === 'agent_settled') settled.resolve();
        });
        try {
          await session.prompt('/goal Report READY');
          await settled.promise;
        } finally {
          unsubscribe();
        }
        checkRounds();
      });
      function checkRounds() {
        assert.equal(steps.length, 4);
        assert.match(steps[1].content[0].text, /Working/);
        assert.equal(steps[2].content[0]?.text ?? steps[2].content, followUp);
        assert.match(steps[3].content[0].text, /\[assistant\] READY/);
      }
      break;
    }
    case 'pi-teamwork': {
      await compare('issue_get', { id: 'PI-17' }, /Check parity/);
      break;
    }
    case 'pi-browser-use':
      await compare('browser_tools', { group: 'network' }, /Activated.*network/i);
      break;
    case 'pi-computer-use':
      await compare('computer_use_tools', { group: 'diagnostics' }, /Activated.*diagnostics/i);
      break;
    case 'pi-web-access':
      settings({ fetch: { provider: 'local' } });
      await compare(
        'web_fetch',
        { url: 'http://127.0.0.1/', prompt: 'test' },
        /invalid_request/,
        true,
      );
      break;
    default:
      throw Error('Missing Roam scenario for ' + id);
  }
  assert.deepEqual(harness.errors, []);
  console.log('Verified', id);

  async function compare(name, args, expected, error = false) {
    const result = await call(name, args);
    assert.match(JSON.stringify(result), expected);
    await checkCli(id, name, plugin, agent, async (_, cli) => {
      const actual = await cli(args, error);
      assert.deepEqual(actual, result);
    });
  }
}
