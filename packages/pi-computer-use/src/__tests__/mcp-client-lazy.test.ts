import { describe, expect, it, vi } from 'vitest';

const loaded = vi.hoisted(() => ({ client: 0, stdio: 0 }));
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => {
  loaded.client++;
  // biome-ignore lint/complexity/useArrowFunction: arrow functions are not constructible; the mock must survive `new Client(...)`.
  const Client = vi.fn(function () {
    return {
      connect: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
  });
  return { Client };
});
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => {
  loaded.stdio++;
  return { StdioClientTransport: vi.fn(), getDefaultEnvironment: () => ({}) };
});

describe('MCP SDK loading', () => {
  it('loads the MCP client and stdio transport on the first connection, not with the module', async () => {
    const { CuaDriverClient } = await import('../mcp-client.js');
    const client = new CuaDriverClient({ mode: 'path', binaryPath: '/opt/cua-driver' });
    expect(loaded).toEqual({ client: 0, stdio: 0 });

    const internals = client as unknown as {
      ensureExecutable: () => void;
      startDaemon: () => Promise<void>;
    };
    internals.ensureExecutable = () => {};
    internals.startDaemon = async () => {};
    await client.connect();
    expect(loaded).toEqual({ client: 1, stdio: 1 });
    await client.close();
  });
});
