#!/usr/bin/env node
// An offline MCP driver. Each session proxy runs in a different process.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

if (process.argv[2] === 'serve') {
  console.error('daemon listening on fixture');
  process.stdin.resume();
  setInterval(() => {}, 10000);
} else if (process.argv[2] === 'mcp') {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    let result = {};
    if (method === 'initialize') {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
    } else if (method === 'tools/list') {
      result = { tools: ['type_text', 'run_steps', 'list_apps', 'check_permissions'].map((name) => ({
        name,
        description: name,
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            session: { type: 'string' },
            steps: { type: 'array', items: { type: 'object' } },
          },
        },
      })) };
    } else if (method === 'tools/call') {
      if (['type_text', 'run_steps', 'list_apps'].includes(params.name)) {
        const text = params.arguments?.text ?? params.name;
        const record = (event) => appendFileSync(process.argv[1] + '.log', event + ' ' + text + ' ' + process.pid + '\n');
        record('begin');
        if (text === 'first' || params.name === 'run_steps') await delay(500);
        record('end');
      }
      result = { content: [{ type: 'text', text: 'accepted' }] };
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }
}
