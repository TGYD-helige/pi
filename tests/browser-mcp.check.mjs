// Exercise the published bin without workspace links or optional Pi peers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
  const cli = join(cwd, 'node_modules/@amaster.ai/pi-browser-use/dist/cli.js');
  const installed = createRequire(cli);
  for (const peer of ['@earendil-works/pi-ai', '@earendil-works/pi-coding-agent', 'typebox'])
    assert.throws(() => installed.resolve(peer), { code: 'MODULE_NOT_FOUND' });
  const config = join(cwd, 'browser.json');
  writeFileSync(config, JSON.stringify({
    headless: true,
    sessionMode: 'isolated',
    session: { enabled: true, key: 'consumer', retentionMs: 30000 },
  }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, '--config', config],
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      USERPROFILE: cwd,
      CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1',
      CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1',
    },
  });
  await client.connect(transport, { timeout: 20000 });
  const { tools } = await client.listTools({}, { timeout: 30000 });
  assert(tools.some((tool) => tool.name === 'browser_take_screenshot'));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert(!result.isError, result.content[0]?.text);
    return result.content[0].text;
  };
  await call('browser_list_pages', {});
  try {
    const retained = JSON.parse(await call('browser_session', { action: 'retain' }));
    assert.equal(retained.state, 'retained');
  } finally {
    await call('browser_session', { action: 'release' });
  }
  console.log('Standalone MCP tools/list and session retention passed');
} finally {
  await client.close();
  rmSync(cwd, { recursive: true, force: true });
}
