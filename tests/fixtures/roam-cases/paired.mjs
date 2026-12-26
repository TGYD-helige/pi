import assert from 'node:assert/strict';
export const read = { target: 'memory' };
export const add = { ...read, content: 'Fixture prefers apples.' };
const fetch = { url: 'http://127.0.0.1/', prompt: 'test' };
export const commands = [
  ['goal', 'clear', 'pi_goal__tools__goal'],
  ['issues', '', 'pi_teamwork__tools__issues'],
  ['pi-security-reset', '', 'pi_security__tools__pi_security_reset'],
  ['video-gen', 'reload', 'pi_video_gen__tools__video_gen'],
  ['memory', 'read memory', 'pi_memory__tools__memory'],
  ['memory', 'read user extra', 'pi_memory__tools__memory'],
  ['cron', 'list', 'pi_task_scheduler__tools__cron'],
  ['mem0', 'dedup', 'pi_memory_mem0__tools__mem0'],
  ['mem0', 'search fixture', 'pi_memory_mem0__tools__mem0'],
  ['image-gen', 'list', 'pi_image_gen__tools__image_gen'],
  ['video-gen', 'models', 'pi_video_gen__tools__video_gen'],
  ['channel', 'bridge status', 'pi_channels__tools__channel'],
];
// Each case runs through CLI tool_execution_end and a separate Roam Agent turn.
// Repeating activation checks that the selection survives the first call.
export const checks = [
  ['pi-memory', 'memory_add', add, /"success":true/],
  ['pi-memory', 'memory_read', read, /Fixture prefers apples/],
  ['pi-browser-use', 'browser_tools', { group: 'network' }, /Activated.*network/i],
  ['pi-browser-use', 'browser_tools', { group: 'network' }, /Already active/i],
  ['pi-computer-use', 'computer_use_tools', { group: 'diagnostics' }, /Activated.*diagnostics/i],
  ['pi-computer-use', 'computer_use_tools', { group: 'diagnostics' }, /Already active/i],
  ['pi-teamwork', 'issue_list', { status: 'todo' }, /Check parity/],
  ['pi-teamwork', 'issue_get', { id: 'PI-17' }, /Check parity/],
  ['pi-channels', 'notify', { action: 'list-adapters' }, /sink adapter/],
  ['pi-channels', 'notify', { action: 'send', text: 'fixture' }, /adapter_required/, true],
  ['pi-task-scheduler', 'scheduler_list', {}, /"total":0/],
  ['pi-video-gen', 'video_capabilities', {}, /"models"/],
  [
    'pi-video-gen',
    'video_generate',
    { prompt: { visuals: 'fixture', action: 'move' } },
    /key/i,
    true,
  ],
  ['pi-image-gen', 'image_generate', { prompt: 'fixture' }, /image_generate_failed/, true],
  ['pi-web-access', 'web_fetch', fetch, /invalid_request/, true],
  [
    'pi-memory-mem0',
    'mem0_memory',
    { action: 'search', query: 'fixture' },
    /Fixture memory via Mem0/,
  ],
];

export async function comparePaired({ run, call, toolResults, replies, verified, activated }) {
  const names = () =>
    run(
      'return Object.keys(tools).filter(name=>name.startsWith("pi_browser_use__tools__")||name.startsWith("pi_computer_use__tools__")).map(name=>name.split("__tools__")[1]).sort()',
    );
  const before = new Set(await names());
  // Keep independent comparison failures visible in one CI run.
  const failures = [];
  for (const [i, [pkg, name, args, pattern]] of checks.entries()) {
    try {
      const value = await call(pkg.replaceAll('-', '_') + '__tools__' + name, args);
      assert.match(JSON.stringify(value), pattern, name + JSON.stringify(value).slice(0, 200));
      assert.deepEqual(value, toolResults[i], name);
      verified.add(pkg);
    } catch (error) {
      failures.push(new Error(pkg + '/' + name, { cause: error }));
    }
  }
  for (const [name, args, key] of commands) {
    try {
      const output = await call(key, { args });
      assert.equal(output[0]?.text ?? output.message, replies.get(name + args), name);
    } catch (error) {
      failures.push(new Error('/' + name, { cause: error }));
    }
  }
  if (failures.length) throw new AggregateError(failures, 'CLI and Roam behavior differs');

  const added = (await names()).filter((name) => !before.has(name));
  assert.deepEqual(added, activated, 'Newly activated tools differ between CLI and Roam');
}
