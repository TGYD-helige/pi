import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const { piVersion } = vi.hoisted(() => ({ piVersion: { value: '1.2.0' } }));

import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';

// --- Mocks ---

const mockPrepareBrowserProfile = vi.hoisted(() => vi.fn());

vi.mock('../profile.js', () => ({ prepareBrowserProfile: mockPrepareBrowserProfile }));

const mockListAllTools = vi.fn(() =>
  Promise.resolve([
    {
      name: 'click',
      description: 'Click an element.',
      inputSchema: {
        type: 'object' as const,
        properties: { pageId: { type: 'number' as const } },
        required: ['pageId'],
      },
    },
    {
      name: 'take_snapshot',
      description: 'Take snapshot.',
      inputSchema: { type: 'object' as const },
    },
    {
      name: 'take_screenshot',
      description: 'Take screenshot.',
      inputSchema: { type: 'object' as const },
    },
    {
      name: 'lighthouse_audit',
      description: 'Run audit.',
      inputSchema: { type: 'object' as const },
    },
    {
      name: 'navigate_page',
      description: 'Navigate.',
      inputSchema: { type: 'object' as const },
    },
  ]),
);

const mockCallTool = vi.fn(
  (_name: string, _args: Record<string, unknown>, _signal?: AbortSignal): Promise<CallToolResult> =>
    Promise.resolve({
      content: [{ type: 'text', text: 'Tool result' }],
    }),
);

const mockConnect = vi.fn(() => Promise.resolve());
const mockClose = vi.fn(() => Promise.resolve());
const mockComplete = vi.fn((..._args: any[]) =>
  Promise.resolve({ content: [{ type: 'text', text: 'Visual result' }] }),
);

vi.mock('@earendil-works/pi-ai/compat', () => ({ complete: mockComplete }));

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    connect = mockConnect;
    listTools = vi.fn(() => mockListAllTools().then((tools) => ({ tools, nextCursor: undefined })));
    callTool = vi.fn(
      (
        req: { name: string; arguments: Record<string, unknown> },
        _schema: unknown,
        options?: { signal?: AbortSignal },
      ) => mockCallTool(req.name, req.arguments, options?.signal),
    );
    ping = vi.fn(() => Promise.resolve({}));
    close = mockClose;
  },
}));

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    onerror: unknown;
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    readFileSync: vi.fn(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

// --- Helpers ---

interface RegisteredTool {
  prepareLoadout?: (loadout: {
    declared: { name: string }[];
  }) => { hiddenDeclarations: readonly string[] } | undefined;
  exposure?: string;
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: unknown;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<unknown>;
}

const registeredTools = new Map<string, RegisteredTool>();
const sessionStartHandlers: Array<(...args: any[]) => Promise<void>> = [];
const sessionShutdownHandlers: Array<() => Promise<void>> = [];
const activeTools: string[] = [];

const mockPi = {
  registerMcpServer: vi.fn(),
  registerTool: vi.fn((tool: RegisteredTool) => {
    registeredTools.set(tool.name, tool);
    // Mirror the runtime: newly registered tools become active by default.
    if (
      (!tool.exposure || tool.exposure === 'direct' || tool.exposure === 'model-only') &&
      !activeTools.includes(tool.name)
    )
      activeTools.push(tool.name);
  }),
  registerCommand: vi.fn(),
  on: vi.fn((event: string, handler: (...args: any[]) => Promise<void>) => {
    if (event === 'session_start') sessionStartHandlers.push(handler);
    if (event === 'session_shutdown') sessionShutdownHandlers.push(handler);
  }),
  getAllTools: () =>
    [...registeredTools.values()].map(({ exposure, ...tool }) => ({
      ...tool,
      ...(piVersion.value === '1.2.0' ? { exposure: exposure ?? 'direct' } : {}),
    })),
  getActiveTools: vi.fn(() => [...activeTools]),
  setActiveTools: vi.fn((names: string[]) => {
    activeTools.length = 0;
    activeTools.push(...names);
  }),
};

const {
  default: browserUseExtension,
  BrowserSessionClient,
  BrowserSessionError,
  buildSandboxToolCatalog,
} = await import('../index.js');
const fs = await import('node:fs');

/** Register the extension and fire session_start. */
async function startExtension(config?: Record<string, unknown>) {
  if (config) {
    const fs = await import('node:fs');
    (fs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      JSON.stringify({ 'pi-browser-use': config }),
    );
  }

  activeTools.length = 0;
  activeTools.push('read', 'bash');
  browserUseExtension(mockPi as any);

  const fakeEvent = { type: 'session_start', reason: 'startup' };
  const fakeCtx = { cwd: process.cwd() };
  for (const handler of sessionStartHandlers) {
    await handler(fakeEvent, fakeCtx);
  }
}

/** Fire all session_shutdown handlers. */
async function shutdownExtension() {
  for (const handler of sessionShutdownHandlers) {
    await handler();
  }
}

// --- Tests ---

describe('browserUseExtension', () => {
  beforeEach(() => {
    vi.mocked(fs.readFileSync)
      .mockReset()
      .mockImplementation(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
    piVersion.value = '1.2.0';
    registeredTools.clear();
    sessionStartHandlers.length = 0;
    sessionShutdownHandlers.length = 0;
    mockPi.registerTool.mockClear();
    mockPi.registerCommand.mockClear();
    mockPi.on.mockClear();
    mockConnect.mockClear();
    mockCallTool.mockClear();
    mockClose.mockClear();
    mockComplete.mockClear();
    mockListAllTools.mockClear();
    mockPrepareBrowserProfile.mockClear();
  });

  afterEach(() => vi.restoreAllMocks());

  test('registers session_start and session_shutdown handlers', () => {
    browserUseExtension(mockPi as any);

    expect(mockPi.on).toHaveBeenCalledWith('session_start', expect.any(Function));
    expect(mockPi.on).toHaveBeenCalledWith('session_shutdown', expect.any(Function));
  });

  describe('config loading', () => {
    it('discovers tools without attaching and returns a coded refusal on the first action', async () => {
      const connect = vi
        .spyOn(BrowserSessionClient.prototype, 'connect')
        .mockRejectedValue(
          new BrowserSessionError('Session is occupied.', undefined, 'session_busy'),
        );
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({
          'pi-browser-use': {
            session: { enabled: true, key: 'isolated-observer', retentionMs: 1000 },
          },
        }),
      );
      await startExtension();
      expect(connect).not.toHaveBeenCalled();
      expect(
        await registeredTools.get('browser_click')!.execute('id', {}, undefined, undefined, {}),
      ).toMatchObject({ isError: true, structuredContent: { error: { code: 'session_busy' } } });
    });
    it.each([
      '界'.repeat(30000),
      'row\n'.repeat(3000),
    ])('bounds session-mode tool text before returning it to Pi', async (large) => {
      vi.spyOn(BrowserSessionClient.prototype, 'connect').mockResolvedValue();
      vi.spyOn(BrowserSessionClient.prototype, 'listAllTools').mockImplementation(mockListAllTools);
      vi.spyOn(BrowserSessionClient.prototype, 'close').mockResolvedValue();
      vi.spyOn(BrowserSessionClient.prototype, 'callTool').mockResolvedValue({
        content: [
          { type: 'text', text: large },
          { type: 'text', text: large },
        ],
      });
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({
          'pi-browser-use': {
            session: { enabled: true, key: 'bounded-output', retentionMs: 1000 },
          },
        }),
      );
      await startExtension();
      const result = await registeredTools
        .get('browser_take_snapshot')!
        .execute('test', {}, undefined, undefined, {});
      const output = result as { content: Array<{ text?: string }>; details?: unknown };
      const text = output.content.map((item) => item.text ?? '').join('\n');
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(50 * 1024);
      expect(text.split('\n').length).toBeLessThanOrEqual(2000);
      expect(output.details).toBeUndefined();
      await shutdownExtension();
    });
    test('uses defaults when config.json is missing', async () => {
      await startExtension();
      // Should still register tools — no crash
      expect(registeredTools.size).toBeGreaterThan(0);
    });

    test('reads pi-browser-use section from config.json', async () => {
      await startExtension({ headless: true });
      expect(registeredTools.size).toBeGreaterThan(0);
    });

    it('prepares the resolved browser profile before connecting', async () => {
      await startExtension({ sessionMode: 'persistent', userDataDir: '/tmp/test-profile' });

      expect(mockPrepareBrowserProfile).toHaveBeenCalledWith(
        expect.objectContaining({ sessionMode: 'persistent', userDataDir: '/tmp/test-profile' }),
      );
    });
  });

  describe('tool registration (session_start)', () => {
    describe('packaged tool catalogs', () => {
      let upstreamConfigRoot: string;

      beforeEach(async () => {
        const fixture = await import('node:fs/promises');
        const root = await fixture.mkdtemp(join(tmpdir(), 'pi-browser-mcp-config-'));
        upstreamConfigRoot = root;
        vi.stubEnv(process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_CONFIG_HOME', root);
        return async () => {
          vi.unstubAllEnvs();
          await fixture.rm(root, { recursive: true, force: true });
        };
      });

      const packagedBrowser = {
        sessionMode: 'existing' as const,
        wsEndpoint: 'ws://127.0.0.1:9222/unavailable',
        extraArgs: ['--allow-unrestricted-paths'],
        session: { enabled: true, key: 'fixture-browser', retentionMs: 60_000 },
      };

      async function withPackagedCatalog(catalog: string, test: () => Promise<void>) {
        const fixture = await import('node:fs/promises');
        const dir = await fixture.mkdtemp(join(tmpdir(), 'pi-browser-catalog-'));
        const file = join(dir, 'sandbox-tool-catalog.json');
        try {
          await fixture.writeFile(file, catalog);
          const handle = await fixture.open(file, 'r');
          vi.mocked(fixture.open).mockResolvedValueOnce(handle);
          await test();
        } finally {
          await fixture.rm(dir, { recursive: true, force: true });
        }
      }

      it('registers packaged browser tools before connecting and connects when the tool is used', async () => {
        const catalog = JSON.stringify(await buildSandboxToolCatalog(packagedBrowser));
        mockListAllTools.mockClear();
        await withPackagedCatalog(catalog, async () => {
          const config = { ...packagedBrowser, wsEndpoint: 'ws://127.0.0.1:9223/execution' };
          vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ 'pi-browser-use': config }));
          const connect = vi.spyOn(BrowserSessionClient.prototype, 'connect').mockResolvedValue();
          const call = vi.spyOn(BrowserSessionClient.prototype, 'callTool').mockResolvedValue({
            content: [{ type: 'text', text: 'Tool result' }],
          });
          try {
            await startExtension();
            expect(registeredTools.has('browser_click')).toBe(true);
            expect(mockListAllTools).not.toHaveBeenCalled();
            expect(connect).not.toHaveBeenCalled();
            const signal = new AbortController().signal;
            await registeredTools
              .get('browser_click')!
              .execute('id', { pageId: 1 }, signal, undefined, {});
            expect(connect).toHaveBeenCalled();
            expect(call).toHaveBeenCalledWith('click', { pageId: 1 }, signal);
          } finally {
            await shutdownExtension();
          }
        });
      });

      it('uses live discovery when an upstream config is present', async () => {
        const fixture = await import('node:fs/promises');
        const catalog = JSON.stringify(await buildSandboxToolCatalog(packagedBrowser));
        const configDirectory =
          process.platform === 'win32'
            ? join(upstreamConfigRoot, 'Google', 'cd4a')
            : join(upstreamConfigRoot, 'cd4a');
        await fixture.mkdir(configDirectory, { recursive: true });
        await fixture.writeFile(join(configDirectory, 'config.json'), '{"categoryNetwork":false}');
        mockListAllTools.mockClear();
        await withPackagedCatalog(catalog, async () => {
          vi.mocked(fs.readFileSync).mockReturnValue(
            JSON.stringify({ 'pi-browser-use': packagedBrowser }),
          );
          try {
            await startExtension();
            expect(mockListAllTools).toHaveBeenCalledOnce();
          } finally {
            await shutdownExtension();
          }
        });
        await expect(buildSandboxToolCatalog(packagedBrowser)).rejects.toThrow(
          'fixed tool profile',
        );
      });

      it.each([
        'different profile',
        'malformed file',
      ])('uses live discovery for a %s', async (reason) => {
        const catalog =
          reason === 'malformed file'
            ? '{"schema":'
            : JSON.stringify(
                await buildSandboxToolCatalog({ ...packagedBrowser, categoryNetwork: false }),
              );
        mockListAllTools.mockClear();
        await withPackagedCatalog(catalog, async () => {
          vi.mocked(fs.readFileSync).mockReturnValue(
            JSON.stringify({ 'pi-browser-use': packagedBrowser }),
          );
          try {
            await startExtension();
            expect(mockListAllTools).toHaveBeenCalledOnce();
            expect(registeredTools.has('browser_click')).toBe(true);
          } finally {
            await shutdownExtension();
          }
        });
      });
    });

    it('keeps the session usable when startup discovery fails and retries on demand', async () => {
      mockListAllTools.mockRejectedValueOnce(new Error('spawn chrome-devtools-mcp ENOENT'));
      const notify = vi.fn();
      browserUseExtension(mockPi as any);
      await sessionStartHandlers[0]!(
        { type: 'session_start' },
        { cwd: process.cwd(), ui: { notify } },
      );

      expect(notify).toHaveBeenCalledWith(expect.stringContaining('/browser-tools'), 'warning');
      expect(registeredTools.has('browser_click')).toBe(false);

      const result = (await registeredTools
        .get('browser_tools')!
        .execute('id', {}, undefined, undefined, {})) as { content: { text: string }[] };

      expect(registeredTools.has('browser_click')).toBe(true);
      expect(result.content[0]!.text).toContain('Browser tool groups:');
      await shutdownExtension();
    });

    it('reports a failed discovery retry safely from the tool and the command', async () => {
      const failure = new Error('spawn /opt/secret/chrome ENOENT');
      mockListAllTools
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(failure);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        browserUseExtension(mockPi as any);
        await sessionStartHandlers[0]!(
          { type: 'session_start' },
          { cwd: process.cwd(), ui: { notify: vi.fn() } },
        );

        const result = (await registeredTools
          .get('browser_tools')!
          .execute('id', {}, undefined, undefined, {})) as {
          isError?: boolean;
          content: { text: string }[];
        };
        const command = mockPi.registerCommand.mock.calls.find(
          ([name]) => name === 'browser-tools',
        )![1] as { handler: (args: string, ctx: unknown) => Promise<void> };
        const notify = vi.fn();
        await command.handler('network', { ui: { notify } });

        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).not.toContain('Inspect the current page');
        expect(result.content[0]!.text).toMatch(
          /^\[browser_tools_failed\] Browser tool discovery failed/,
        );
        expect(result.content[0]!.text).toContain('Cause: spawn /opt/secret/chrome ENOENT');
        expect(notify).toHaveBeenCalledWith(
          expect.stringContaining('Cause: spawn /opt/secret/chrome ENOENT'),
          'error',
        );
        expect(log).toHaveBeenCalledWith(expect.stringContaining('tool discovery failed'));
        expect(JSON.stringify(log.mock.calls)).not.toContain('/opt/secret');
      } finally {
        log.mockRestore();
        await shutdownExtension();
      }
    });

    it('hides session controls after switching from enabled to disabled sessions', async () => {
      vi.spyOn(BrowserSessionClient.prototype, 'connect').mockResolvedValue();
      vi.spyOn(BrowserSessionClient.prototype, 'listAllTools').mockImplementation(mockListAllTools);
      vi.spyOn(BrowserSessionClient.prototype, 'close').mockResolvedValue();
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({
          'pi-browser-use': { session: { enabled: true, key: 'switch-test', retentionMs: 1000 } },
        }),
      );
      await startExtension();
      expect(mockPi.getActiveTools()).toContain('browser_session');

      await shutdownExtension();
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ 'pi-browser-use': { session: { enabled: false } } }),
      );
      await sessionStartHandlers[0]!({ type: 'session_start' }, { cwd: process.cwd() });

      expect(mockPi.getActiveTools()).not.toContain('browser_session');
      expect(registeredTools.get('browser_session')!.prepareLoadout?.({ declared: [] })).toEqual({
        hiddenDeclarations: ['browser_session'],
      });
    });

    it('cancels slash-command session operations with the Pi context signal', async () => {
      vi.spyOn(BrowserSessionClient.prototype, 'connect').mockResolvedValue();
      vi.spyOn(BrowserSessionClient.prototype, 'listAllTools').mockImplementation(mockListAllTools);
      vi.spyOn(BrowserSessionClient.prototype, 'control').mockImplementation((_action, signal) => {
        if (!signal) return Promise.resolve({ state: 'retained' });
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({
          'pi-browser-use': { session: { enabled: true, key: 'command-test', retentionMs: 1000 } },
        }),
      );
      await startExtension();
      const command = mockPi.registerCommand.mock.calls.find(
        ([name]) => name === 'browser-session',
      );
      const controller = new AbortController();
      const notify = vi.fn();
      const result = command![1].handler('retain', {
        signal: controller.signal,
        ui: { notify },
      });
      controller.abort();

      await expect(result).rejects.toBe(controller.signal.reason);
      expect(notify).not.toHaveBeenCalled();
    });

    it('keeps session controls disabled for ordinary direct browser connections', async () => {
      await startExtension();
      expect(registeredTools.has('browser_session')).toBe(false);
      expect(mockPi.registerCommand.mock.calls.some(([name]) => name === 'browser-session')).toBe(
        false,
      );
    });

    test('connects to chrome-devtools-mcp subprocess', async () => {
      await startExtension();
      expect(mockConnect).toHaveBeenCalledTimes(1);
    });

    test('prefixes all tools with browser_', async () => {
      await startExtension();

      for (const name of registeredTools.keys()) {
        expect(name.startsWith('browser_')).toBe(true);
      }
    });

    test('registers expected upstream tools', async () => {
      await startExtension();

      const names = [...registeredTools.keys()];
      expect(names).toContain('browser_click');
      expect(names).toContain('browser_take_snapshot');
      expect(names).toContain('browser_navigate_page');
    });

    it('preserves required pageId parameters from page-scoped upstream tools', async () => {
      await startExtension();

      const tool = registeredTools.get('browser_click')!;
      expect(tool.parameters).toMatchObject({
        properties: { pageId: { type: 'number' } },
        required: ['pageId'],
      });
      expect(tool.promptSnippet).toContain('browser_list_pages');
      expect(tool.promptGuidelines).toEqual(
        expect.arrayContaining([expect.stringContaining('pageId')]),
      );
    });

    test('registers lighthouse_audit but defers it into its tool group', async () => {
      await startExtension();

      expect(registeredTools.has('browser_lighthouse_audit')).toBe(true);
      expect(mockPi.getActiveTools()).not.toContain('browser_lighthouse_audit');
    });

    describe('deferred tool groups', () => {
      it('defers every upstream tool with the lazy profile on native Pi', async () => {
        await startExtension({ toolProfile: 'lazy' });

        for (const tool of await mockListAllTools()) {
          const name = `browser_${tool.name}`;
          expect(registeredTools.get(name)).toMatchObject({
            exposure: 'deferred',
            namespace: { name: 'browser' },
          });
          expect(mockPi.getActiveTools()).not.toContain(name);
        }
        expect(mockPi.getActiveTools()).toEqual(expect.arrayContaining(['read', 'bash']));
      });

      it.each([
        'core',
        'lazy',
      ])('keeps manual activation on legacy Pi with %s', async (toolProfile) => {
        piVersion.value = '0.85.1';
        await startExtension({ toolProfile });
        expect(registeredTools.get('browser_click')).not.toHaveProperty('exposure');
        expect(registeredTools.get('browser_lighthouse_audit')).not.toHaveProperty('exposure');
        expect(mockPi.getActiveTools()).toEqual(
          expect.arrayContaining(['browser_click', 'browser_navigate_page', 'read', 'bash']),
        );
        expect(mockPi.getActiveTools()).not.toContain('browser_lighthouse_audit');
        await registeredTools
          .get('browser_tools')!
          .execute('id', { group: 'debugging' }, undefined, undefined, {});
        expect(mockPi.getActiveTools()).toContain('browser_lighthouse_audit');
      });

      it('hides manual discovery only while native tool_search is active', async () => {
        await startExtension();
        const prepare = registeredTools.get('browser_tools')!.prepareLoadout!;
        expect(prepare({ declared: [] })).toBeUndefined();
        expect(prepare({ declared: [{ name: 'tool_search' }] })).toEqual({
          hiddenDeclarations: ['browser_tools'],
        });
        expect(prepare({ declared: [] })).toBeUndefined();
      });

      it('makes optional browser tools natively discoverable without activating them', async () => {
        await startExtension();
        expect(registeredTools.get('browser_lighthouse_audit')).toMatchObject({
          exposure: 'deferred',
          namespace: { name: 'browser' },
        });
        expect(registeredTools.get('browser_click')).toMatchObject({
          exposure: 'direct',
          namespace: { name: 'browser' },
        });
        expect(mockPi.getActiveTools()).not.toContain('browser_lighthouse_audit');
      });
      it('activates only the core profile by default', async () => {
        await startExtension();

        const active = mockPi.getActiveTools();
        expect(active).toContain('browser_click');
        expect(active).toContain('browser_navigate_page');
        expect(active).toContain('browser_take_snapshot');
        expect(active).toContain('browser_tools');
        expect(active).not.toContain('browser_lighthouse_audit');
        expect(active).toContain('read');
        expect(active).toContain('bash');
      });

      it('keeps every upstream tool active with toolProfile full', async () => {
        await startExtension({ toolProfile: 'full' });

        expect(mockPi.getActiveTools()).toContain('browser_lighthouse_audit');
      });

      it.each([
        'core',
        'full',
        'lazy',
      ])('keeps every slim-mode tool direct with the %s profile', async (toolProfile) => {
        mockListAllTools.mockReturnValueOnce(
          Promise.resolve([
            { name: 'navigate', description: 'Navigate.', inputSchema: { type: 'object' } },
            { name: 'evaluate', description: 'Evaluate.', inputSchema: { type: 'object' } },
          ]) as any,
        );
        await startExtension({ slim: true, toolProfile });

        const active = mockPi.getActiveTools();
        expect(active).toContain('browser_navigate');
        expect(active).toContain('browser_evaluate');
        expect(registeredTools.get('browser_navigate')?.exposure).toBe('direct');
        expect(registeredTools.get('browser_evaluate')?.exposure).toBe('direct');
      });

      it('lists groups without activating when no group is given', async () => {
        await startExtension();

        const result = (await registeredTools
          .get('browser_tools')!
          .execute('id', {}, undefined, undefined, {})) as any;

        expect(result.isError).not.toBe(true);
        expect(result.content[0].text).toContain('debugging');
        expect(mockPi.getActiveTools()).not.toContain('browser_lighthouse_audit');
      });

      it('activates a group for the following turns', async () => {
        await startExtension();

        const result = (await registeredTools
          .get('browser_tools')!
          .execute('id', { group: 'debugging' }, undefined, undefined, {})) as any;

        expect(result.isError).not.toBe(true);
        expect(result.content[0].text).toContain('browser_lighthouse_audit');
        expect(mockPi.getActiveTools()).toContain('browser_lighthouse_audit');
      });

      it('errors on an unknown group', async () => {
        await startExtension();

        const result = (await registeredTools
          .get('browser_tools')!
          .execute('id', { group: 'nope' }, undefined, undefined, {})) as any;

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('Unknown group');
      });

      it('activates a group via the slash command', async () => {
        await startExtension();
        const command = mockPi.registerCommand.mock.calls.find((c) => c[0] === 'browser-tools');
        const notify = vi.fn();

        await (command![1] as any).handler('debugging', { ui: { notify } });

        expect(mockPi.getActiveTools()).toContain('browser_lighthouse_audit');
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('debugging'), 'info');
      });
    });

    test('augments tool descriptions with usage hints', async () => {
      await startExtension();

      const clickTool = registeredTools.get('browser_click');
      expect(clickTool!.description).toContain('uid');

      const snapshotTool = registeredTools.get('browser_take_snapshot');
      expect(snapshotTool!.description).toContain('Call this FIRST');
    });

    test('registers analyze_screenshot when visionModel is configured', async () => {
      await startExtension({
        visionModel: { provider: 'openai', model: 'gpt-4o' },
      });

      const tool = registeredTools.get('browser_analyze_screenshot');
      expect(tool).toBeDefined();
      expect(tool!.parameters).toMatchObject({
        properties: { pageId: { type: 'number' } },
        required: ['pageId'],
      });
      expect(tool!.promptSnippet).toContain('browser_list_pages');
    });

    it.each([
      ['error', 'http_error'],
      ['aborted', 'cancelled'],
      ['empty', 'invalid_response'],
    ])('marks %s vision results as failed analysis', async (kind, category) => {
      await startExtension({ visionModel: { provider: 'fixture', model: 'fixture' } });
      mockCallTool.mockResolvedValueOnce({
        content: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }],
      });
      mockComplete.mockResolvedValueOnce(
        Object.assign(
          { content: [{ type: 'text', text: kind === 'empty' ? '  ' : 'partial test-token' }] },
          {
            stopReason: kind === 'empty' ? 'stop' : kind,
            errorMessage: kind === 'error' ? 'HTTP 403: test-token' : 'test-token',
          },
        ),
      );
      const result = await registeredTools
        .get('browser_analyze_screenshot')!
        .execute('id', {}, undefined, undefined, {
          modelRegistry: {
            find: () => ({ id: 'fixture', provider: 'fixture' }),
            getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
          },
        });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {
          errorCategory: category,
          ...(kind !== 'empty'
            ? { error: { cause: { message: expect.stringContaining('test-token') } } }
            : {}),
        },
      });
      expect(JSON.stringify(result)).not.toContain('Fields:');
    });

    it('omits temperature when the configured vision model uses reasoning', async () => {
      await startExtension({
        visionModel: { provider: 'deepseek-integration', model: 'kimi-k2.6' },
      });
      mockCallTool.mockResolvedValueOnce({
        content: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }],
      } as any);
      const tool = registeredTools.get('browser_analyze_screenshot')!;
      const ctx = {
        modelRegistry: {
          find: vi.fn(() => ({
            id: 'kimi-k2.6',
            provider: 'deepseek-integration',
            reasoning: true,
          })),
          getApiKeyAndHeaders: vi.fn(() => Promise.resolve({ ok: true, apiKey: 'key' })),
        },
      };

      await tool.execute('call-1', { pageId: 7 }, undefined, undefined, ctx);

      const options = mockComplete.mock.calls[0]![2] as Record<string, unknown>;
      expect(options).toMatchObject({ maxTokens: 2048 });
      expect(options).not.toHaveProperty('temperature');
    });

    it("uses Pi's registry so providers registered by extensions work", async () => {
      await startExtension({ visionModel: { provider: 'claude-sdk', model: 'claude-opus' } });
      mockCallTool.mockResolvedValueOnce({
        content: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }],
      } as any);
      // Like Pi's ModelRegistry, streamSimple is a method that needs its receiver.
      const modelRegistry = {
        result: { content: [{ type: 'text', text: 'Registry analysis' }] },
        find: () => ({ id: 'claude-opus', provider: 'claude-sdk', api: 'claude-agent-sdk' }),
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'resolved-once' }),
        streamSimple: vi.fn(function (
          this: { result: unknown },
          _m: unknown,
          _c: unknown,
          _o?: object,
        ) {
          return { result: () => Promise.resolve(this.result) };
        }),
      };
      const result = await registeredTools
        .get('browser_analyze_screenshot')!
        .execute('id', {}, undefined, undefined, { modelRegistry });
      expect(JSON.stringify(result)).toContain('Registry analysis');
      expect(mockComplete).not.toHaveBeenCalled();
      // The registry resolves credentials per request.
      expect(modelRegistry.streamSimple.mock.calls[0]![2]).not.toHaveProperty('apiKey');
    });

    test('does not register analyze_screenshot without visionModel', async () => {
      await startExtension();

      expect(registeredTools.has('browser_analyze_screenshot')).toBe(false);
    });

    it('returns visual analysis failures as tool errors', async () => {
      await startExtension({
        visionModel: { provider: 'openai', model: 'gpt-4o' },
      });
      const tool = registeredTools.get('browser_analyze_screenshot')!;

      const result = (await tool.execute('call-1', { pageId: 7 }, undefined, undefined, {})) as {
        isError?: boolean;
      };

      expect(result.isError).toBe(true);
    });

    it.each([
      ['HTTP 403: test-token', 'http_error'],
      ['Timed out after 5000 ms: test-token', 'timeout'],
      ['test-token', 'request_failed'],
    ])('preserves explicit upstream failures in Cause: %s', async (message, category) => {
      await startExtension();
      mockCallTool.mockResolvedValueOnce({
        isError: true,
        content: [
          { type: 'text', text: message },
          { type: 'image', data: 'test-token', mimeType: 'image/png' },
        ],
        structuredContent: { error: 'test-token', body: 'private body' },
      });
      const result = await registeredTools
        .get('browser_click')!
        .execute('call-1', {}, undefined, undefined, {});
      expect(result).toMatchObject({
        isError: true,
        content: [
          {
            type: 'text',
            text: expect.stringContaining(`Cause (chrome-devtools-mcp): ${message}`),
          },
        ],
        structuredContent: {
          errorCategory: category,
          error: {
            cause: {
              source: 'chrome-devtools-mcp',
              message,
            },
          },
        },
      });
    });

    it('forwards the Pi abort signal during visual screenshot capture', async () => {
      await startExtension({
        visionModel: { provider: 'openai', model: 'gpt-4o' },
      });
      const tool = registeredTools.get('browser_analyze_screenshot')!;
      const controller = new AbortController();

      await tool.execute('call-1', { pageId: 7 }, controller.signal, undefined, {});

      expect(mockCallTool).toHaveBeenCalledWith(
        'take_screenshot',
        { pageId: 7 },
        expect.any(AbortSignal),
      );
      controller.abort();
      expect(mockCallTool.mock.calls.at(-1)![2]!.aborted).toBe(true);
    });
  });

  describe('tool execution (callTool)', () => {
    test('routes browser_click to upstream click', async () => {
      await startExtension();
      const clickTool = registeredTools.get('browser_click')!;

      await clickTool.execute('call-1', { pageId: 7, uid: '1_2' }, undefined, undefined, {});

      expect(mockCallTool).toHaveBeenCalledWith(
        'click',
        { pageId: 7, uid: '1_2' },
        expect.any(AbortSignal),
      );
    });

    it('forwards the Pi abort signal to the browser client', async () => {
      await startExtension();
      const clickTool = registeredTools.get('browser_click')!;
      const controller = new AbortController();

      await clickTool.execute('call-1', {}, controller.signal, undefined, {});

      expect(mockCallTool).toHaveBeenCalledWith('click', {}, expect.any(AbortSignal));
      controller.abort();
      expect(mockCallTool.mock.calls.at(-1)![2]!.aborted).toBe(true);
    });

    test('returns upstream text content', async () => {
      await startExtension();
      const clickTool = registeredTools.get('browser_click')!;

      const result = (await clickTool.execute('call-1', {}, undefined, undefined, {})) as {
        content: Array<{ type: string; text: string }>;
      };

      expect(result.content[0]!.text).toBe('Tool result');
    });

    test('strips embedded page snapshot from non-snapshot results', async () => {
      mockCallTool.mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: 'Clicked\n## Latest page snapshot\n<tree>data</tree>',
          },
        ],
      });

      await startExtension();
      const clickTool = registeredTools.get('browser_click')!;

      const result = (await clickTool.execute('call-1', {}, undefined, undefined, {})) as {
        content: Array<{ type: string; text: string }>;
      };

      expect(result.content[0]!.text).toContain('Clicked');
      expect(result.content[0]!.text).not.toContain('Latest page snapshot');
    });

    test('returns fallback empty text when upstream returns no content', async () => {
      mockCallTool.mockResolvedValueOnce({ content: [] });

      await startExtension();
      const clickTool = registeredTools.get('browser_click')!;

      const result = (await clickTool.execute('call-1', {}, undefined, undefined, {})) as {
        content: Array<{ type: string; text: string }>;
      };

      expect(result.content).toHaveLength(1);
      expect(result.content[0]!.text).toBe('');
    });
  });

  describe('tool execution edge cases', () => {
    test('reports that a click was never sent when the browser session is unavailable', async () => {
      await startExtension();
      const click = registeredTools.get('browser_click')!;
      await shutdownExtension();

      const result = await click.execute('call', {}, undefined, undefined, {});
      expect(result).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining('The browser tool call was not sent.') }],
      });
      expect(JSON.stringify(result)).not.toContain('may have completed');
      expect(mockCallTool).not.toHaveBeenCalled();
    });

    test('shows the driver snapshot prerequisite to the agent', async () => {
      mockCallTool.mockResolvedValueOnce({
        content: [
          { type: 'text', text: 'No snapshot found for page 1. Use take_snapshot to capture one.' },
        ],
        isError: true,
      });
      await startExtension();

      const result = await registeredTools
        .get('browser_click')!
        .execute('call-1', {}, undefined, undefined, {});
      expect(result).toMatchObject({
        isError: true,
        content: [
          {
            type: 'text',
            text: '[browser_snapshot_required] Click was rejected before execution.\nCause (chrome-devtools-mcp): No snapshot found for page 1. Use take_snapshot to capture one.',
          },
        ],
        structuredContent: {
          error: {
            code: 'browser_snapshot_required',
            message: 'Click was rejected before execution.',
            cause: {
              source: 'chrome-devtools-mcp',
              message: 'No snapshot found for page 1. Use take_snapshot to capture one.',
            },
          },
        },
      });
    });

    test('warns that earlier form fields may have changed when a later element is stale', async () => {
      mockListAllTools.mockResolvedValueOnce([
        { name: 'fill_form', description: 'Fill fields.', inputSchema: { type: 'object' } },
      ]);
      const message = 'Element uid "1_999" not found on page 1.';
      mockCallTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: message }],
        isError: true,
      });
      await startExtension();

      const result = await registeredTools.get('browser_fill_form')!.execute(
        'call',
        {
          elements: [
            { uid: '1_1', value: 'first field' },
            { uid: '1_999', value: 'missing field' },
          ],
        },
        undefined,
        undefined,
        {},
      );
      expect(result).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining('Earlier fields may already have changed.') }],
        structuredContent: {
          error: {
            code: 'browser_element_stale',
            cause: { source: 'chrome-devtools-mcp', message },
            recovery: expect.stringContaining('inspect the form'),
          },
        },
      });
    });

    test('preserves unrecognized driver diagnostic text in Cause', async () => {
      mockCallTool.mockResolvedValueOnce({
        content: [
          {
            type: 'text',
            text: 'Error: No snapshot found for page 1. Use take_snapshot to capture one. extra detail',
          },
        ],
        isError: true,
      });
      await startExtension();
      const result = await registeredTools
        .get('browser_click')!
        .execute('call', {}, undefined, undefined, {});
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {
          error: {
            code: 'browser_click_failed',
            cause: {
              source: 'chrome-devtools-mcp',
              message:
                'Error: No snapshot found for page 1. Use take_snapshot to capture one. extra detail',
            },
          },
        },
      });
    });

    test('passes isError and upstream error text through from upstream result', async () => {
      mockCallTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: 'Error: element not found' }],
        isError: true,
      } as any);

      await startExtension();
      const clickTool = registeredTools.get('browser_click')!;

      const result = (await clickTool.execute('call-1', {}, undefined, undefined, {})) as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };

      expect(result.content[0]!.text).toContain('Browser tool failed');
      expect(result.content[0]!.text).toContain(
        'Cause (chrome-devtools-mcp): Error: element not found',
      );
      expect(result.isError).toBe(true);
    });

    test('appends overlay hint for click action blocked by overlay', async () => {
      mockCallTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: 'Element is not interactable' }],
      });

      await startExtension();
      const clickTool = registeredTools.get('browser_click')!;

      const result = (await clickTool.execute('call-1', {}, undefined, undefined, {})) as {
        content: Array<{ type: string; text: string }>;
      };

      expect(result.content[0]!.text).toContain('overlay');
    });

    test('appends stale hint when result mentions stale element', async () => {
      mockCallTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: 'Error: stale element reference' }],
      });

      await startExtension();
      const clickTool = registeredTools.get('browser_click')!;

      const result = (await clickTool.execute('call-1', {}, undefined, undefined, {})) as {
        content: Array<{ type: string; text: string }>;
      };

      expect(result.content[0]!.text).toContain('take_snapshot');
    });

    test('handles upstream result with multiple text items', async () => {
      mockCallTool.mockResolvedValueOnce({
        content: [
          { type: 'text', text: 'Line 1' },
          { type: 'text', text: 'Line 2' },
        ],
      });

      await startExtension();
      const navTool = registeredTools.get('browser_navigate_page')!;

      const result = (await navTool.execute(
        'call-1',
        { url: 'http://x' },
        undefined,
        undefined,
        {},
      )) as {
        content: Array<{ type: string; text: string }>;
      };

      expect(result.content).toHaveLength(2);
      expect(result.content[0]!.text).toBe('Line 1');
      expect(result.content[1]!.text).toBe('Line 2');
    });

    test('does not strip snapshot from take_snapshot result', async () => {
      mockCallTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: 'Snapshot\n## Latest page snapshot\n<tree>data</tree>' }],
      });

      await startExtension();
      const snapshotTool = registeredTools.get('browser_take_snapshot')!;

      const result = (await snapshotTool.execute('call-1', {}, undefined, undefined, {})) as {
        content: Array<{ type: string; text: string }>;
      };

      expect(result.content[0]!.text).toContain('Latest page snapshot');
    });

    it('forwards screenshot image content to Pi', async () => {
      mockCallTool.mockResolvedValueOnce({
        content: [{ type: 'image', data: 'base64data', mimeType: 'image/png' }],
      } as any);

      await startExtension();
      const screenshotTool = registeredTools.get('browser_take_screenshot')!;

      const result = (await screenshotTool.execute('call-1', {}, undefined, undefined, {})) as {
        content: Array<{ type: string; data: string; mimeType: string }>;
      };

      expect(result.content).toEqual([
        { type: 'image', data: 'base64data', mimeType: 'image/png' },
      ]);
    });
  });

  describe('lifecycle (session_shutdown)', () => {
    test('closes the chrome-devtools-mcp subprocess', async () => {
      await startExtension();
      await shutdownExtension();

      expect(mockClose).toHaveBeenCalledTimes(1);
    });

    test('no-ops when shutdown called without prior start', async () => {
      browserUseExtension(mockPi as any);

      // Fire shutdown without ever calling session_start
      await shutdownExtension();

      expect(mockClose).not.toHaveBeenCalled();
    });
  });
});
