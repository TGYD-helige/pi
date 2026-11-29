import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';

const execFile = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('Unexpected subprocess');
  }),
);
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile,
}));

afterEach(() => {
  vi.doUnmock('@modelcontextprotocol/sdk/client/index.js');
  vi.doUnmock('@modelcontextprotocol/sdk/client/stdio.js');
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

async function loadClient({ holdImport = false } = {}) {
  vi.resetModules();
  execFile.mockClear();
  const loaded = { client: 0, stdio: 0 };
  const importing = deferred();
  const releaseImport = deferred();
  if (!holdImport) releaseImport.resolve();
  const transport = vi.fn();
  vi.doMock('@modelcontextprotocol/sdk/client/index.js', async () => {
    loaded.client++;
    importing.resolve();
    await releaseImport.promise;
    return {
      Client: class {
        async connect() {}
        async close() {}
      },
    };
  });
  vi.doMock('@modelcontextprotocol/sdk/client/stdio.js', () => {
    loaded.stdio++;
    return { StdioClientTransport: transport, getDefaultEnvironment: () => ({}) };
  });
  const { CuaDriverClient } = await import('../mcp-client.js');
  const client = new CuaDriverClient({ mode: 'path', binaryPath: '/opt/cua-driver' });
  const connectDaemon = vi.fn().mockResolvedValue({
    layout: { binaryPath: '/opt/cua-driver', embedded: false },
    socket: 'fixture',
  });
  (client as unknown as { connectDaemon: typeof connectDaemon }).connectDaemon = connectDaemon;
  return { client, loaded, importing, releaseImport, connectDaemon, transport };
}

describe('MCP SDK loading', () => {
  it('loads the MCP client and stdio transport on the first connection, not with the module', async () => {
    const { client, loaded } = await loadClient();
    try {
      expect(loaded).toEqual({ client: 0, stdio: 0 });
      await client.connect();
      expect(loaded).toEqual({ client: 1, stdio: 1 });
    } finally {
      await client.close();
    }
    expect(execFile.mock.calls).toHaveLength(0);
  });

  it('leaves the transport unopened when its only caller cancels during SDK loading', async () => {
    const { client, importing, releaseImport, connectDaemon, transport } = await loadClient({
      holdImport: true,
    });
    const caller = new AbortController();
    const pending = client.connect(caller.signal);
    try {
      await importing.promise;
      caller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      releaseImport.resolve();
      await setImmediate();
      expect(connectDaemon).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
      await client.connect();
      expect(transport).toHaveBeenCalledOnce();
    } finally {
      releaseImport.resolve();
      await client.close();
    }
  });

  it('opens one connection for remaining callers when a shared SDK wait is cancelled', async () => {
    const { client, importing, releaseImport, transport } = await loadClient({
      holdImport: true,
    });
    const caller = new AbortController();
    const cancelled = client.connect(caller.signal);
    const active = [client.connect(), client.connect()];
    try {
      await importing.promise;
      caller.abort();
      await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
      releaseImport.resolve();
      await Promise.all(active);
      expect(transport).toHaveBeenCalledOnce();
    } finally {
      releaseImport.resolve();
      await client.close();
      await Promise.allSettled([cancelled, ...active]);
    }
  });
});
