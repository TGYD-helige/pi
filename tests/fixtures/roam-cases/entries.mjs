import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Use Pi's own package discovery and loader, including its host import mapping.
export function checkCliEntries(cli, modules, work) {
  const packages = ['pi-security', 'pi-task-scheduler', 'pi-telemetry'].map((id) =>
    join(modules, '@amaster.ai', id),
  );
  const { bin } = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8'));
  const output = execFileSync(
    process.execPath,
    [
      join(cli, bin.pi),
      '--mode',
      'rpc',
      '--no-session',
      '--offline',
      '--no-extensions',
      '--no-skills',
      ...packages.flatMap((dir) => ['-e', dir]),
    ],
    {
      cwd: work,
      input: '{"type":"get_commands"}\n',
      encoding: 'utf8',
      timeout: 30000,
    },
  );
  const events = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert(!events.some((event) => event.type === 'extension_error'));
  const response = events.find((event) => event.command === 'get_commands');
  assert(response?.success);
  for (const name of ['pi-security-status', 'cron', 'telemetry']) {
    assert(
      response.data.commands.some((command) => command.name === name),
      name,
    );
  }
  assert(
    events.some((event) => event.method === 'setStatus' && event.statusText === 'telemetry: ready'),
  );
  console.log('Packed security, scheduler and telemetry CLI entries passed via RPC');
}
