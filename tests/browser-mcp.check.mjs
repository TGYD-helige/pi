// Exercise the published bin without workspace links or optional Pi peers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../packages/pi-browser-use/package.json', import.meta.url));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const cwd = mkdtempSync(join(tmpdir(), 'pi-browser-mcp-'));
const packs = resolve(process.argv[2]);
const client = new Client({ name: 'consumer', version: '1' });
try {
  const files = ['pi-shared', 'pi-browser-use'].map((name) =>
    join(packs, readdirSync(packs).find((file) => file.startsWith('amaster.ai-' + name + '-'))),
  );
  execFileSync('npm', ['install', '--prefix', cwd, '--ignore-scripts', '--no-audit', '--no-fund', ...files], { cwd, timeout: 120000 });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(cwd, 'node_modules/@amaster.ai/pi-browser-use/dist/cli.js')],
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd },
  });
  await client.connect(transport, { timeout: 20000 });
  const { tools } = await client.listTools({}, { timeout: 30000 });
  assert(tools.some((tool) => tool.name === 'browser_take_screenshot'));
  console.log('Standalone MCP tools/list passed');
} finally {
  await client.close();
  rmSync(cwd, { recursive: true, force: true });
}
