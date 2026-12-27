import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function installDriver(home) {
  const driver = join(home, 'desktop-driver.mjs');
  writeFileSync(driver, readFileSync(new URL('./desktop-driver.mjs', import.meta.url)), { mode: 0o700 });
  return driver;
}

export function desktopActions(driver) {
  if (!existsSync(driver + '.log')) return [];
  return readFileSync(driver + '.log', 'utf8').trim().split('\n')
    .map((line) => line.split(' ').slice(0, 2).join(' '));
}

export async function checkCliDesktop(session, scripted, ai, driver) {
  const runner = session.extensionRunner;
  const batch = 'computer_use_run_steps';
  const type = 'computer_use_type_text';
  const inputEvents = [];
  const stop = session.subscribe((event) => {
    if (event.type === 'tool_execution_end') inputEvents.push([event.toolName, event.isError]);
  });
  session.setActiveToolsByName([...session.getActiveToolNames(), batch]);
  const ui = runner.getUIContext();
  let approved = false;
  runner.setUIContext({
    ...ui,
    async confirm(_title, message) {
      approved = message.includes('run_steps');
      return approved;
    },
  }, 'rpc');
  scripted.setResponses([
    ai.fauxAssistantMessage([
      ai.fauxToolCall(batch, { session: 'named', steps: [{ tool: 'click', args: { x: 3, y: 3 } }] }),
      ai.fauxToolCall(type, { text: 'second' }),
    ], { stopReason: 'toolUse' }),
    ai.fauxAssistantMessage('done'),
  ]);
  try {
    await session.prompt('Check ordered inputs on the offline desktop driver');
  } finally {
    stop();
    runner.setUIContext(ui, 'rpc');
  }
  assert(approved);
  assert.deepEqual(inputEvents, [[batch, false], [type, false]]);
  assert.deepEqual(desktopActions(driver),
    ['begin run_steps', 'end run_steps', 'begin second', 'end second']);
  rmSync(driver + '.log');
}
