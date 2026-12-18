const { piVersion } = vi.hoisted(() => ({ piVersion: { value: '1.2.0' } }));

import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

Object.defineProperty(process, 'platform', { value: 'darwin' });

type UpstreamResult = {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type LiveTool = {
  name: string;
  description?: string;
  inputSchema: unknown;
};

// Model only the tools exercised by these tests. Platform CI checks the real catalog.
const bundledTools: LiveTool[] = [
  'browser_click',
  'browser_dialog',
  'browser_download',
  'browser_navigate',
  'browser_pointer',
  'browser_prepare',
  'browser_select',
  'browser_set_input_files',
  'browser_type',
  'check_permissions',
  'click',
  'move_cursor',
  'invoke_menu',
  'bring_to_front',
  'escalate_session',
  'replay_trajectory',
  'clipboard_read',
  'clipboard_write',
  'get_accessibility_tree',
  'get_browser_state',
  'get_config',
  'get_guide',
  'get_session',
  'get_window_state',
  'health_report',
  'install_extension',
  'kill_app',
  'launch_app',
  'list_apps',
  'list_sessions',
  'list_windows',
  'run_script',
  'run_steps',
  'start_recording',
  'start_session',
  'stop_recording',
  'type_text',
  'verify_state',
  'double_click',
  'right_click',
  'drag',
  'press_key',
  'hotkey',
  'set_value',
  'scroll',
  'zoom',
].map((name) => ({
  name,
  description:
    name === 'start_recording'
      ? 'To record a named session, pass its label here and reuse it for the recorded actions and stop_recording.'
      : name,
  inputSchema:
    name === 'list_sessions'
      ? { type: 'object', properties: { limit: { type: 'integer', format: 'uint32', minimum: 0 } } }
      : { type: 'object' },
}));
bundledTools.push({
  name: 'parse_visual_regions',
  inputSchema: {
    type: 'object',
    properties: {
      options: {
        type: 'object',
        properties: { kinds: { type: 'array', items: { type: 'string', enum: ['text', 'icon'] } } },
      },
    },
  },
});
let mockManifestJson: string | null | undefined;
let mockVersionTag: string | null = 'cua-driver-rs-v0.65.0\n';
let waitForVersionTag: ((signal?: AbortSignal) => Promise<string>) | undefined;

function abortableDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  let markStarted!: () => void;
  let signal: AbortSignal | undefined;
  let aborted = false;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  const started = new Promise<void>((resolveStarted) => {
    markStarted = resolveStarted;
  });
  return {
    started,
    wait(nextSignal?: AbortSignal) {
      signal = nextSignal;
      const onAbort = () => {
        aborted = true;
        reject(signal?.reason);
      };
      signal?.aborted ? onAbort() : signal?.addEventListener('abort', onAbort, { once: true });
      markStarted();
      return promise;
    },
    resolve,
    get aborted() {
      return aborted;
    },
  };
}

let mockConfigContent: string | null = null;
let mockConnect: (signal?: AbortSignal) => Promise<void> = async () => {};
let mockClose: () => Promise<void> = async () => {};
let mockCallTool: (
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  transport?: typeof lastTransport,
) => UpstreamResult | Promise<UpstreamResult> = () => ({
  content: [{ type: 'text', text: 'Action executed.' }],
});
let mockLiveTools: readonly LiveTool[] = bundledTools;
let lastTransportOptions: Record<string, unknown> | undefined;
let lastRequestOptions: Record<string, unknown> | undefined;
let lastTransport: { onclose?: () => void; onerror?: (error: Error) => void } | undefined;
let closeCount = 0;

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class MockClient {
    private transport: typeof lastTransport;
    async connect(transport: typeof lastTransport, options?: { signal?: AbortSignal }) {
      this.transport = transport;
      return mockConnect(options?.signal);
    }
    async close() {
      closeCount++;
      await mockClose();
    }
    async listTools() {
      return { tools: mockLiveTools, nextCursor: undefined };
    }
    async callTool(
      request: { name: string; arguments?: Record<string, unknown> },
      _schema: unknown,
      options: Record<string, unknown> | undefined,
    ) {
      lastRequestOptions = options;
      return mockCallTool(
        request.name,
        request.arguments ?? {},
        options?.signal as AbortSignal | undefined,
        this.transport,
      );
    }
  },
}));

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  getDefaultEnvironment: () => ({}),
  StdioClientTransport: class MockTransport {
    onclose?: () => void;
    onerror?: (error: Error) => void;
    constructor(options: Record<string, unknown>) {
      lastTransportOptions = options;
      lastTransport = this;
    }
  },
}));

function probeResult(stdout: string) {
  return (...args: unknown[]) => {
    const callback = args.at(-1);
    if (typeof callback === 'function') callback(null, { stdout, stderr: '' });
    return {} as ReturnType<typeof execFile>;
  };
}

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => {
    const child = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
    };
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    queueMicrotask(() => {
      child.emit('spawn');
      child.stderr.emit('data', 'daemon listening on');
      child.emit('exit', 0);
    });
    return child;
  }),
  execFile: vi.fn((...args: unknown[]) => {
    const callback = args.at(-1);
    if (typeof callback === 'function')
      callback(null, { stdout: args[0] === '/usr/bin/osascript' ? '101 4 12' : '', stderr: '' });
  }),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(true),
    accessSync: vi.fn(),
    chmodSync: vi.fn(),
    readFileSync: vi.fn(() => {
      if (mockConfigContent !== null) return mockConfigContent;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (file: string, flags?: string | number) => {
      if (String(file).endsWith('settings.json')) {
        if (mockConfigContent === null)
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        const data = Buffer.from(mockConfigContent, 'utf8');
        let offset = 0;
        return {
          stat: async () => ({ isFile: () => true, size: data.length }),
          read: async (buf: Buffer, bufOffset: number, length: number) => {
            const remaining = data.length - offset;
            if (remaining <= 0) return { bytesRead: 0, buffer: buf };
            const count = Math.min(length, remaining);
            data.copy(buf, bufOffset, offset, offset + count);
            offset += count;
            return { bytesRead: count, buffer: buf };
          },
          close: async () => {},
        } as unknown as Awaited<ReturnType<typeof actual.open>>;
      }
      return actual.open(file, flags);
    },
    readFile: async (file: string, options: { encoding: BufferEncoding; signal?: AbortSignal }) => {
      if (file.endsWith('tools.json')) {
        if (mockManifestJson === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return (
          mockManifestJson ??
          JSON.stringify({
            driverVersion: '0.65.0',
            generatedFrom:
              process.platform === 'darwin'
                ? 'darwin-universal'
                : `${process.platform}-${process.arch}`,
            tools: bundledTools,
          })
        );
      }
      if (file.endsWith('.version')) {
        if (waitForVersionTag) return waitForVersionTag(options.signal);
        if (mockVersionTag === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return mockVersionTag;
      }
      return actual.readFile(file, options);
    },
  };
});

vi.mock('../vision.js', () => ({
  createPiVisionCaller: () => async () => 'vision analysis',
}));

interface RegisteredTool {
  prepareLoadout?: (loadout: {
    declared: { name: string }[];
  }) => { hiddenDeclarations: readonly string[] } | undefined;
  exposure?: string;
  name: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: readonly string[];
  parameters?: { properties?: Record<string, unknown> };
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: typeof mockCtx,
  ) => Promise<unknown>;
}

interface RegisteredCommand {
  handler: (args: unknown, ctx: typeof mockCtx) => Promise<void>;
}

const tools = new Map<string, RegisteredTool>();
const commands = new Map<string, RegisteredCommand>();
const handlers: Record<string, Array<(event: unknown, ctx: typeof mockCtx) => Promise<void>>> = {};
const notify = vi.fn();
const activeTools: string[] = [];
const mockCtx = {
  cwd: '/tmp',
  signal: undefined as AbortSignal | undefined,
  hasUI: true,
  ui: { notify, confirm: vi.fn().mockResolvedValue(true) },
  modelRegistry: { find: vi.fn(), getApiKeyAndHeaders: vi.fn() },
};
const mockPi = {
  getFlag: vi.fn(),
  registerFlag: vi.fn(),
  registerMcpServer: vi.fn(),
  registerTool: vi.fn((tool: RegisteredTool) => {
    tools.set(tool.name, tool);
    // Mirror the runtime: newly registered tools become active by default.
    if (
      (!tool.exposure || tool.exposure === 'direct' || tool.exposure === 'model-only') &&
      !activeTools.includes(tool.name)
    )
      activeTools.push(tool.name);
  }),
  registerCommand: vi.fn((name: string, command: RegisteredCommand) => commands.set(name, command)),
  on: vi.fn((event: string, handler: (event: unknown, ctx: typeof mockCtx) => Promise<void>) => {
    handlers[event] ??= [];
    handlers[event].push(handler);
  }),
  getAllTools: () =>
    [...tools.values()].map(({ exposure, ...tool }) => ({
      ...tool,
      ...(piVersion.value === '1.2.0' ? { exposure: exposure ?? 'direct' } : {}),
    })),
  getActiveTools: vi.fn(() => [...activeTools]),
  setActiveTools: vi.fn((names: string[]) => {
    activeTools.length = 0;
    activeTools.push(...names);
  }),
};

const { CuaDriverClient } = await import('../mcp-client.js');
const { default: computerUseExtension } = await import('../index.js');
const originalCallTool = CuaDriverClient.prototype.callTool;

async function start(config?: Record<string, unknown>, platform = 'darwin') {
  Object.defineProperty(process, 'platform', { value: platform });
  mockConfigContent = config ? JSON.stringify({ 'pi-computer-use': config }) : null;
  tools.clear();
  commands.clear();
  activeTools.length = 0;
  activeTools.push('read', 'bash', 'edit');
  for (const key of Object.keys(handlers)) delete handlers[key];
  computerUseExtension(mockPi as never);
  for (const handler of handlers.session_start ?? []) await handler({}, mockCtx);
}

describe('computerUseExtension', () => {
  function enableAutomation() {
    mockPi.getFlag.mockImplementation((flag) =>
      flag === 'computer-use-unsafe-automation' ? true : undefined,
    );
  }

  beforeEach(() => {
    piVersion.value = '1.2.0';
    mockPi.getFlag.mockReset();
    mockConnect = async () => {};
    mockClose = async () => {};
    mockCallTool = (name) =>
      name === 'check_permissions'
        ? {
            content: [{ type: 'text', text: 'Permissions granted.' }],
            structuredContent: { accessibility: true, screen_recording: true },
          }
        : { content: [{ type: 'text', text: 'Action executed.' }] };
    mockLiveTools = bundledTools;
    mockManifestJson = undefined;
    mockVersionTag = 'cua-driver-rs-v0.65.0\n';
    waitForVersionTag = undefined;
    lastRequestOptions = undefined;
    lastTransport = undefined;
    closeCount = 0;
    notify.mockClear();
    mockCtx.ui.confirm.mockReset().mockResolvedValue(true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const handler of handlers.session_shutdown ?? []) await handler({}, mockCtx);
    Object.defineProperty(process, 'platform', { value: 'darwin' });
  });

  it('orders desktop input without serializing independent window reads', async () => {
    await start();
    for (const name of [
      'launch_app',
      'click',
      'type_text',
      'press_key',
      'drag',
      'scroll',
      'set_value',
    ]) {
      expect(tools.get(`computer_use_${name}`), name).toMatchObject({
        executionMode: 'sequential',
      });
    }
    for (const name of ['get_window_state', 'list_windows']) {
      const tool = tools.get(`computer_use_${name}`);
      expect(tool).toBeDefined();
      expect(tool).not.toHaveProperty('executionMode');
    }
  });

  it('registers the pinned Rust tool manifest on macOS', async () => {
    await start();

    expect(tools.size).toBe(bundledTools.length + 1);
    expect(tools.has('computer_use_tools')).toBe(true);
    expect(tools.has('computer_use_start_session')).toBe(true);
    expect(tools.has('computer_use_health_report')).toBe(true);
    expect(tools.has('computer_use_get_accessibility_tree')).toBe(true);
    expect(tools.has('computer_use_screenshot')).toBe(false);
  });

  it('declares the visual parser kinds as an explicit string array for model providers', async () => {
    await start();

    expect(tools.get('computer_use_parse_visual_regions')?.parameters).toMatchObject({
      properties: {
        options: {
          properties: {
            kinds: {
              type: 'array',
              items: { type: 'string', enum: ['text', 'icon'] },
            },
          },
        },
      },
    });
  });

  it('keeps optional perception hints focused on each tool', async () => {
    await start();

    const parser = tools.get('computer_use_parse_visual_regions')?.description;
    expect(parser).toContain('Requires optional Perception');
    expect(parser).toContain('not_installed');
    expect(parser).toContain('computer_use_install_extension');
    const installer = tools.get('computer_use_install_extension')?.description;
    expect(installer).toContain('local signed catalog');
    expect(installer).toContain('does not download artifacts');
    expect(installer).toContain('README.md#optional-local-perception');
  });

  it('describes how to record actions from the named proxy', async () => {
    await start();
    expect(tools.get('computer_use_start_recording')?.description).toContain(
      'To record a named session, pass its label here and reuse it for the recorded actions and stop_recording.',
    );
  });

  it.each([
    ['the setting', 900, '600', '900'],
    ['the environment when the setting is absent', undefined, '600', '600'],
    ['the environment when the setting is invalid', 0, '600', '600'],
    ['the Driver default when both are absent', undefined, undefined, undefined],
  ] as const)('uses %s for the session idle timeout on macOS', async (_, setting, env, expected) => {
    vi.stubEnv('CUA_DRIVER_RS_SESSION_IDLE_TTL_SECS', env);
    try {
      await start({ sessionIdleTimeoutSeconds: setting });
      await tools.get('computer_use_get_config')!.execute('id', {}, undefined, undefined, mockCtx);

      const launch = vi.mocked(spawn).mock.calls.findLast(([, args]) => args?.[0] === 'serve');
      expect(launch?.[1]).toContain('--embedded');
      expect(launch?.[2]?.env?.CUA_DRIVER_RS_SESSION_IDLE_TTL_SECS).toBe(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['linux', 'win32'] as const)('uses the idle timeout setting on %s', async (platform) => {
    await start({ sessionIdleTimeoutSeconds: 900 }, platform);
    await tools.get('computer_use_get_config')!.execute('id', {}, undefined, undefined, mockCtx);

    const launch = vi.mocked(spawn).mock.calls.findLast(([, args]) => args?.[0] === 'serve');
    expect(launch?.[2]?.env?.CUA_DRIVER_RS_SESSION_IDLE_TTL_SECS).toBe('900');
  });

  it('declares the limit accepted by the bundled session listing tool', async () => {
    await start();
    expect(tools.get('computer_use_list_sessions')?.parameters).toMatchObject({
      properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } },
    });
  });

  it('corrects the bundled session limit when path mode falls back without a binary', async () => {
    await start({ mode: 'path' });
    expect(tools.get('computer_use_list_sessions')?.parameters).toMatchObject({
      properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } },
    });
  });

  it('does not narrow the session limit for a custom macOS Driver', async () => {
    mockCallTool = vi.fn(() => ({ content: [{ type: 'text', text: 'Action executed.' }] }));
    await start({ mode: 'path', binaryPath: '/opt/cua-driver' });
    expect(tools.get('computer_use_list_sessions')?.parameters).toMatchObject({
      properties: { limit: { type: 'integer', minimum: 0, maximum: 4_294_967_295 } },
    });

    await tools
      .get('computer_use_list_sessions')!
      .execute('id', { limit: 200 }, undefined, undefined, mockCtx);
    expect(mockCallTool).toHaveBeenLastCalledWith(
      'list_sessions',
      { limit: 200 },
      expect.any(AbortSignal),
      expect.any(Object),
    );
  });

  it('reports the running bundled Driver TTL in all session observations', async () => {
    vi.stubEnv('CUA_DRIVER_RS_SESSION_IDLE_TTL_SECS', '600');
    try {
      await start({ sessionIdleTimeoutSeconds: 900 });
      const onCall = mockCallTool;
      const session = { state: 'active', idle_seconds: 25, expires_in_seconds: 274 };
      mockCallTool = (name, args) => {
        if (name === 'get_session')
          return { structuredContent: { ...session, session: args.session ?? null } };
        if (name === 'list_sessions')
          return {
            structuredContent: {
              sessions: [
                { ...session, session: null },
                { ...session, session: 'by-driver', expires_in_seconds: 474 },
                { ...session, session: 'long-idle', idle_seconds: 350, expires_in_seconds: 0 },
              ],
              next_cursor: null,
            },
          };
        if (name === 'browser_prepare') {
          return {
            structuredContent: {
              lifecycle: {
                owner: 'session',
                idle_expires_in_seconds: 300,
                process_ends_with_session: true,
                profile_persists_after_session: false,
              },
            },
          };
        }
        return onCall(name, args);
      };
      const call = (name: string, args = {}) =>
        tools.get(`computer_use_${name}`)!.execute(name, args, undefined, undefined, mockCtx);
      expect(await call('list_sessions')).toMatchObject({
        details: {
          sessions: [
            { expires_in_seconds: 874 },
            { expires_in_seconds: 474 },
            { expires_in_seconds: 549 },
          ],
          next_cursor: null,
        },
      });
      expect(await call('get_session', { session: 'named' })).toMatchObject({
        details: { session: 'named', expires_in_seconds: 874 },
      });
      expect(await call('browser_prepare', { session: 'named' })).toMatchObject({
        details: { lifecycle: { idle_expires_in_seconds: 900 } },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('preserves lifecycle values reported by a custom Driver', async () => {
    await start({ mode: 'path', binaryPath: '/opt/cua-driver', sessionIdleTimeoutSeconds: 900 });
    const onCall = mockCallTool;
    mockCallTool = (name, args) =>
      name === 'get_session'
        ? { structuredContent: { state: 'active', idle_seconds: 1, expires_in_seconds: 298 } }
        : onCall(name, args);
    expect(
      await tools.get('computer_use_get_session')!.execute('id', {}, undefined, undefined, mockCtx),
    ).toMatchObject({ details: { expires_in_seconds: 298 } });
  });

  it('passes the optional extension catalog and store to the macOS daemon and proxy', async () => {
    vi.stubEnv('CUA_DRIVER_PERCEPTION_CATALOG', '/reviewed/catalog.json');
    vi.stubEnv('CUA_DRIVER_RS_HOME', '/isolated/driver-home');
    try {
      await start();
      await tools.get('computer_use_get_config')!.execute('id', {}, undefined, undefined, mockCtx);
      const launch = vi.mocked(spawn).mock.calls.findLast(([, args]) => args?.[0] === 'serve');
      expect(launch?.[2]?.env).toMatchObject({
        CUA_DRIVER_EMBEDDED: '1',
        CUA_DRIVER_PERCEPTION_CATALOG: '/reviewed/catalog.json',
        CUA_DRIVER_RS_HOME: '/isolated/driver-home',
      });
      expect(lastTransportOptions?.env).toMatchObject({
        CUA_DRIVER_EMBEDDED: '1',
        CUA_DRIVER_PERCEPTION_CATALOG: '/reviewed/catalog.json',
        CUA_DRIVER_RS_HOME: '/isolated/driver-home',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not start the macOS driver to discover its live schema', async () => {
    let connects = 0;
    mockConnect = async () => {
      connects++;
    };
    mockLiveTools = [
      {
        name: 'platform_specific_tool',
        description: 'Live platform contract',
        inputSchema: { type: 'object', properties: {} },
      },
    ];

    await start();

    expect(connects).toBe(0);
    expect(tools.has('computer_use_platform_specific_tool')).toBe(false);
    expect(tools.has('computer_use_click')).toBe(true);
  });

  it.each([
    'browser_click',
    'browser_type',
    'browser_select',
    'browser_navigate',
    'browser_pointer',
    'browser_set_input_files',
    'browser_download',
  ])('subscribes to dialogs before %s can open one', async (name) => {
    const calls: Array<{
      name: string;
      args: Record<string, unknown>;
      signal: AbortSignal | undefined;
    }> = [];
    const controller = new AbortController();
    await start({ confirmDangerousActions: false });
    mockCallTool = (tool, args, signal) => {
      calls.push({ name: tool, args, signal });
      return tool === 'browser_dialog'
        ? { structuredContent: { status: 'ok', present: false } }
        : { content: [{ type: 'text', text: 'ok' }] };
    };
    await tools.get(`computer_use_${name}`)!.execute(
      'action',
      {
        session: 'test-session',
        target_id: 'bt-123',
        tab_id: 'tab-456',
      },
      controller.signal,
      undefined,
      mockCtx,
    );
    const browserCalls = calls.filter((call) => call.name.startsWith('browser_'));
    expect(browserCalls.map((call) => call.name)).toEqual(['browser_dialog', name]);
    expect(browserCalls[0]).toEqual({
      name: 'browser_dialog',
      args: {
        session: 'test-session',
        target_id: 'bt-123',
        tab_id: 'tab-456',
        action: 'inspect',
      },
      signal: expect.any(AbortSignal),
    });
    controller.abort();
    expect(browserCalls.every((call) => call.signal?.aborted)).toBe(true);
  });

  it('sanitizes actual driver refusals and keeps the original recovery session', async () => {
    await start();
    mockCallTool = (name) =>
      name === 'get_browser_state'
        ? {
            content: [{ type: 'text', text: 'refused (browser_requires_setup): test-token' }],
            structuredContent: {
              status: 'refused',
              refusal: {
                code: 'browser_requires_setup',
                message: 'test-token',
                detail: {
                  next_call: {
                    tool: 'browser_prepare',
                    arguments: {
                      pid: 123,
                      window_id: 456,
                      session: 'test-token',
                      strategy: { kind: 'existing_profile' },
                    },
                  },
                },
              },
            },
          }
        : { content: [{ type: 'text', text: 'ok' }] };
    const result = await tools
      .get('computer_use_get_browser_state')!
      .execute(
        'state',
        { pid: 123, window_id: 456, session: 'checkout' },
        undefined,
        undefined,
        mockCtx,
      );
    expect(result).toMatchObject({ isError: true });
    expect(result).toMatchObject({
      details: {
        next_call: {
          tool: 'browser_prepare',
          arguments: {
            pid: 123,
            window_id: 456,
            session: 'checkout',
            strategy: { kind: 'existing_profile' },
          },
        },
      },
    });
  });

  it('returns the error code and recovery hint when a browser snapshot requires a tab ID', async () => {
    await start();
    const message = 'snapshot mode requires a tab_id from a prior bind';
    mockCallTool = (name) =>
      name === 'get_browser_state'
        ? {
            content: [{ type: 'text', text: `refused (browser_tab_required): ${message}` }],
            structuredContent: {
              status: 'refused',
              refusal: { code: 'browser_tab_required', message },
            },
          }
        : { content: [{ type: 'text', text: 'ok' }] };

    const result = await tools
      .get('computer_use_get_browser_state')!
      .execute(
        'state',
        { target_id: 'bt-123', session: 'checkout' },
        undefined,
        undefined,
        mockCtx,
      );

    expect(result).toMatchObject({
      isError: true,
      details: { status: 'refused', code: 'browser_tab_required' },
      content: [
        {
          type: 'text',
          text: expect.stringMatching(
            /refused \(browser_tab_required\): snapshot mode requires a tab_id from a prior bind\n.*same session.*pid.*window_id/,
          ),
        },
      ],
    });
  });

  it.each([
    [
      'get_browser_state',
      { tab_id: 'tab-a' },
      'tool_invocation_failed',
      'Missing required integer field: pid',
      'browser_target_required',
      'target_id',
    ],
    [
      'get_browser_state',
      { pid: 7 },
      'tool_invocation_failed',
      'Missing required integer field: window_id',
      'invalid_arguments',
      'window_id',
    ],
    [
      'get_window_state',
      { pid: 7 },
      'tool_invocation_failed',
      'Missing required integer field: window_id',
      'invalid_arguments',
      'window_id',
    ],
    [
      'list_sessions',
      { limit: 0 },
      'invalid_limit',
      'list_sessions.limit must be from 1 to 100',
      'invalid_limit',
      'within the range declared by computer_use_list_sessions',
    ],
    [
      'list_sessions',
      { cursor: 'bad' },
      'invalid_cursor',
      'list_sessions.cursor is invalid',
      'invalid_cursor',
      'without cursor',
    ],
    [
      'get_session',
      { session: 'audit' },
      'session_not_started',
      'session is not visible to this transport',
      'session_not_started',
      'computer_use_start_session',
    ],
  ] as const)('explains why %s was rejected for %j', async (name, args, driverCode, driverText, code, hint) => {
    await start();
    const onCall = mockCallTool;
    mockCallTool = (tool, params) =>
      tool === name
        ? {
            isError: true,
            content: [{ type: 'text', text: driverText }],
            structuredContent: { code: driverCode, hint: 'private diagnostic' },
          }
        : onCall(tool, params);
    const result = await tools
      .get(`computer_use_${name}`)!
      .execute('rejected', args, undefined, undefined, mockCtx);
    expect(result).toMatchObject({
      isError: true,
      details: { status: 'refused', code },
      structuredContent: {
        error: {
          code,
          cause: { source: 'Cua Driver', message: expect.stringContaining(driverText) },
          recovery: expect.stringContaining(hint),
        },
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/execution outcome is unknown/i);
  });

  it('preserves run_script JS errors in Cause instead of hiding them behind driver_tool_failed', async () => {
    enableAutomation();
    await start({ confirmDangerousActions: false, confirmAppLaunch: false });
    mockCallTool = (name) =>
      name === 'run_script'
        ? {
            isError: true,
            content: [{ type: 'text', text: 'TypeError: cua.nonExistentMethod is not a function' }],
          }
        : { content: [{ type: 'text', text: 'ok' }] };

    const result = await tools
      .get('computer_use_run_script')!
      .execute(
        'script-err',
        { script: 'await cua.nonExistentMethod();' },
        undefined,
        undefined,
        mockCtx,
      );

    expect(result).toMatchObject({
      isError: true,
      content: [
        {
          type: 'text',
          text: expect.stringContaining(
            'Cause (Cua Driver): TypeError: cua.nonExistentMethod is not a function',
          ),
        },
      ],
      structuredContent: {
        error: {
          code: 'driver_tool_failed',
          cause: {
            source: 'Cua Driver',
            message: 'TypeError: cua.nonExistentMethod is not a function',
          },
        },
      },
    });
  });

  it('marks a projected browser refusal as failed without exposing private diagnostics', async () => {
    await start();
    mockCallTool = (name) => {
      if (name === 'browser_dialog') return { structuredContent: { status: 'ok', present: false } };
      if (name !== 'browser_click') return { content: [{ type: 'text', text: 'ok' }] };
      return {
        content: [{ type: 'text', text: 'refused (browser_ref_stale): private-driver-text' }],
        structuredContent: {
          effect: 'refused',
          route: 'trusted_input',
          escalation: { target: 'page' },
          error: { code: 'browser_ref_stale', hint: 'private-driver-text' },
        },
      };
    };

    const result = await tools
      .get('computer_use_browser_click')!
      .execute(
        'click',
        { target_id: 'bt-123', tab_id: 'tab-456', ref: 'p0:1', session: 'checkout' },
        undefined,
        undefined,
        mockCtx,
      );

    expect(result).toMatchObject({
      isError: true,
      details: { code: 'browser_ref_stale', effect: 'refused' },
      structuredContent: {
        error: {
          code: 'browser_ref_stale',
          cause: {
            source: 'Cua Driver',
            message: expect.stringContaining('refused (browser_ref_stale): private-driver-text'),
          },
        },
      },
      content: expect.arrayContaining([
        { type: 'text', text: expect.stringContaining('computer_use_get_browser_state') },
      ]),
    });
  });

  it('offers the accessibility route when browser preparation cannot run in the background', async () => {
    await start({ confirmDangerousActions: false });
    mockCallTool = (name) =>
      name === 'browser_prepare'
        ? {
            isError: true,
            content: [{ type: 'text', text: 'browser_prepare refused: private-driver-text' }],
            structuredContent: {
              status: 'refused',
              refusal: {
                code: 'background_unavailable',
                message: 'private-driver-text',
                detail: { limitation: 'private-driver-text' },
              },
              code: 'background_unavailable',
              suggestion:
                'Not blocked: use get_window_state on this window and act through the accessibility tree (set_value, click by element token). If the first read shows only browser chrome and no AXWebArea, read the window again after a moment. Use delivery_mode:"foreground" only if that fails and nobody is using the screen.',
              escalation: { recommended: 'foreground', reason: 'private-driver-text' },
            },
          }
        : { content: [{ type: 'text', text: 'ok' }] };

    const result = await tools
      .get('computer_use_browser_prepare')!
      .execute(
        'prepare',
        { pid: 123, window_id: 456, strategy: { kind: 'existing_profile' }, session: 'checkout' },
        undefined,
        undefined,
        mockCtx,
      );

    expect(result).toMatchObject({
      isError: true,
      details: { code: 'background_unavailable', escalation: { recommended: 'foreground' } },
      structuredContent: {
        error: {
          code: 'background_unavailable',
          cause: {
            source: 'Cua Driver',
            message: expect.stringContaining('browser_prepare refused: private-driver-text'),
          },
        },
      },
      content: expect.arrayContaining([
        {
          type: 'text',
          text: expect.stringMatching(/get_window_state.*set_value.*click/s),
        },
      ]),
    });
  });

  it('exposes isolated browser lifecycle to the model', async () => {
    await start({ confirmDangerousActions: false });
    const lifecycle = {
      owner: 'session',
      idle_expires_in_seconds: 300,
      process_ends_with_session: true,
      profile_persists_after_session: false,
    };
    mockCallTool = (name) =>
      name === 'browser_prepare'
        ? {
            content: [{ type: 'text', text: 'browser_prepare: endpoint available' }],
            structuredContent: {
              status: 'ok',
              prepared: true,
              prepared_pid: 123,
              lifecycle: { ...lifecycle, private: 'private-driver-text' },
            },
          }
        : { content: [{ type: 'text', text: 'ok' }] };

    const result = await tools
      .get('computer_use_browser_prepare')!
      .execute(
        'prepare',
        { allow_launch: true, profile: { mode: 'isolated_new' }, session: 'checkout' },
        undefined,
        undefined,
        mockCtx,
      );

    expect(result).toMatchObject({
      details: { lifecycle },
      content: expect.arrayContaining([
        { type: 'text', text: expect.stringContaining('lifecycle:') },
        ...Object.entries(lifecycle).map(([key, value]) => ({
          type: 'text',
          text: expect.stringContaining(`"${key}":${JSON.stringify(value)}`),
        })),
      ]),
    });
    expect(result).not.toMatchObject({
      content: expect.arrayContaining([
        { type: 'text', text: expect.stringContaining('private-driver-text') },
      ]),
    });
  });

  it('returns the current dialog capability without dispatching a blocked browser action', async () => {
    const calls: string[] = [];
    await start();
    mockCallTool = (name) => {
      calls.push(name);
      return name === 'browser_dialog'
        ? {
            content: [{ type: 'text', text: 'confirm dialog is open' }],
            structuredContent: {
              status: 'ok',
              present: true,
              dialog_id: 'dialog-41',
              kind: 'confirm',
            },
          }
        : { content: [{ type: 'text', text: 'ok' }] };
    };
    const result = await tools.get('computer_use_browser_click')!.execute(
      'action',
      {
        target_id: 'bt-123',
        tab_id: 'tab-456',
      },
      undefined,
      undefined,
      mockCtx,
    );
    expect(result).toMatchObject({ isError: true });
    expect(calls).not.toContain('browser_click');
    expect(JSON.stringify(result)).toContain('dialog-41');
    expect(result).toMatchObject({
      content: expect.arrayContaining([
        { type: 'text', text: expect.stringContaining('dialog-41') },
      ]),
    });
  });

  it('stops before dispatch when dialog observation is cancelled', async () => {
    const controller = new AbortController();
    const reason = new Error('session stopped');
    const calls: string[] = [];
    await start();
    mockCallTool = (name) => {
      calls.push(name);
      if (name === 'browser_dialog') {
        controller.abort(reason);
        throw reason;
      }
      return { content: [{ type: 'text', text: 'ok' }] };
    };
    await expect(
      tools.get('computer_use_browser_click')!.execute(
        'action',
        {
          target_id: 'bt-123',
          tab_id: 'tab-456',
        },
        controller.signal,
        undefined,
        mockCtx,
      ),
    ).rejects.toMatchObject({
      name: 'AbortError',
      message: '[cancelled] The tool call was cancelled.',
    });
    expect(calls).not.toContain('browser_click');
  });

  it.each([
    [undefined, undefined],
    [true, 'unverifiable'],
    [true, 'partial'],
  ])('cleans failed dialog observations and preserves the not-executed hint: %s, %s', async (isError, effect) => {
    const calls: string[] = [];
    await start();
    mockCallTool = (name) => {
      calls.push(name);
      return {
        ...(isError === undefined ? {} : { isError }),
        content: [{ type: 'text', text: 'test-token dialog observation unavailable' }],
        structuredContent: {
          status: 'failed',
          code: 'browser_action_unavailable',
          effect,
          secret: 'test-token',
        },
      };
    };
    const result = await tools.get('computer_use_browser_click')!.execute(
      'action',
      {
        target_id: 'bt-123',
        tab_id: 'tab-456',
      },
      undefined,
      undefined,
      mockCtx,
    );
    expect(result).toMatchObject({ isError: true });
    expect(calls).not.toContain('browser_click');
    expect(JSON.stringify(result)).toContain('was not executed');
    expect(JSON.stringify(result)).not.toContain('execution outcome is unknown');
    expect(JSON.stringify(result)).not.toContain('partially took effect');
    expect(result).toMatchObject({
      structuredContent: {
        error: {
          code: effect ? 'driver_preflight_failed' : 'browser_action_unavailable',
        },
      },
    });
  });

  it('retains the stale binding recovery from a failed browser dialog preflight', async () => {
    await start();
    const onCall = mockCallTool;
    mockCallTool = (name, args) =>
      name === 'browser_dialog'
        ? {
            isError: true,
            structuredContent: { status: 'refused', refusal: { code: 'browser_binding_stale' } },
          }
        : onCall(name, args);
    const result = await tools
      .get('computer_use_browser_click')!
      .execute('action', { target_id: 'bt-123', tab_id: 'tab-456' }, undefined, undefined, mockCtx);
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'browser_binding_stale',
          message: expect.stringContaining('browser_click was not executed'),
          recovery: expect.stringContaining('Rediscover the browser target'),
        },
      },
    });
  });

  it('reports that the action was not dispatched when dialog inspection throws', async () => {
    await start();
    const calls: string[] = [];
    mockCallTool = (name) => {
      calls.push(name);
      if (name === 'browser_dialog') throw new Error('private dialog transport diagnostic');
      return { content: [{ type: 'text', text: 'ok' }] };
    };
    const result = await tools
      .get('computer_use_browser_click')!
      .execute('click', { target_id: 'bt-123', tab_id: 'tab-456' }, undefined, undefined, mockCtx);
    expect(calls).toContain('browser_dialog');
    expect(calls).not.toContain('browser_click');
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'driver_preflight_failed',
          message: 'The requested action was not executed.',
          cause: {
            source: 'Cua Driver',
            message: 'private dialog transport diagnostic',
          },
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('outcome is unknown');
  });

  it('requests macOS permissions once on the first computer-use call', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    mockCallTool = (name, args) => {
      calls.push({ name, args });
      return name === 'check_permissions'
        ? {
            content: [{ type: 'text', text: 'Permissions granted.' }],
            structuredContent: { accessibility: true, screen_recording: true },
          }
        : { content: [{ type: 'text', text: 'ok' }] };
    };
    await start();

    const listApps = tools.get('computer_use_list_apps')!;
    await Promise.all([
      listApps.execute('first', {}, undefined, undefined, mockCtx),
      listApps.execute('second', {}, undefined, undefined, mockCtx),
    ]);

    expect(calls.filter((call) => call.name === 'check_permissions')).toEqual([
      { name: 'check_permissions', args: { prompt: true } },
    ]);
  });

  it('honors an explicit read-only macOS permission check', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    mockCallTool = (name, args) => {
      calls.push({ name, args });
      return { content: [{ type: 'text', text: 'ok' }] };
    };
    await start();

    await tools
      .get('computer_use_check_permissions')!
      .execute('check', { prompt: false }, undefined, undefined, mockCtx);

    expect(calls).toEqual([{ name: 'check_permissions', args: { prompt: false } }]);
  });

  it('lets tools report their own permission requirements', async () => {
    let actionCalled = false;
    mockCallTool = (name) => {
      if (name === 'check_permissions') {
        return { content: [{ type: 'text', text: 'Permission status unavailable.' }] };
      }
      actionCalled = true;
      return { content: [{ type: 'text', text: 'Action executed.' }] };
    };
    await start();

    const result = (await tools
      .get('computer_use_list_apps')!
      .execute('list', {}, undefined, undefined, mockCtx)) as any;

    expect(actionCalled).toBe(true);
    expect(result.isError).not.toBe(true);
  });

  it('runs the requested tool when the macOS permission probe rejects', async () => {
    let permissionChecks = 0;
    let actionCalls = 0;
    mockCallTool = async (name) => {
      if (name === 'check_permissions') {
        permissionChecks++;
        throw new Error('permission dialog token=secret timed out');
      }
      actionCalls++;
      return { content: [{ type: 'text', text: 'Action executed.' }] };
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await start();

    const listApps = tools.get('computer_use_list_apps')!;
    const firstResult = (await listApps.execute('first', {}, undefined, undefined, mockCtx)) as any;
    const secondResult = (await listApps.execute(
      'second',
      {},
      undefined,
      undefined,
      mockCtx,
    )) as any;

    expect(firstResult.isError).not.toBe(true);
    expect(secondResult.isError).not.toBe(true);
    expect(permissionChecks).toBe(1);
    expect(actionCalls).toBe(2);
    const logged = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('macOS permission probe failed');
    expect(logged).not.toContain('token=secret');
  });

  it('lets one caller cancel without aborting another caller first connection', async () => {
    const connection = abortableDeferred<void>();
    mockConnect = connection.wait;
    await start();

    const controller = new AbortController();
    const listApps = tools.get('computer_use_list_apps')!;
    const cancelledCall = listApps.execute('cancelled', {}, controller.signal, undefined, mockCtx);
    await connection.started;
    const activeCall = listApps.execute('active', {}, undefined, undefined, mockCtx);
    controller.abort(new Error('cancelled by user'));

    await expect(cancelledCall).rejects.toThrow('[cancelled] The tool call was cancelled.');
    connection.resolve();
    const activeResult = (await activeCall) as any;
    expect(activeResult.isError).not.toBe(true);
  });

  it('keeps a shared reconnect alive when the first permission probe is cancelled', async () => {
    let connects = 0;
    const reconnect = abortableDeferred<void>();
    mockConnect = (signal) => {
      connects++;
      return connects === 1 ? Promise.resolve() : reconnect.wait(signal);
    };
    await start();

    let disconnectBeforePermission = true;
    vi.spyOn(CuaDriverClient.prototype, 'callTool').mockImplementation(function (
      this: InstanceType<typeof CuaDriverClient>,
      ...args
    ) {
      if (disconnectBeforePermission && args[0] === 'check_permissions') {
        disconnectBeforePermission = false;
        lastTransport?.onclose?.();
      }
      return originalCallTool.apply(this, args);
    });

    const controller = new AbortController();
    const listApps = tools.get('computer_use_list_apps')!;
    const cancelledCall = listApps.execute('cancelled', {}, controller.signal, undefined, mockCtx);
    await reconnect.started;
    const activeCall = listApps.execute('active', {}, undefined, undefined, mockCtx);
    await Promise.resolve();
    controller.abort(new Error('cancelled by user'));

    await expect(cancelledCall).rejects.toThrow('[cancelled] The tool call was cancelled.');
    expect(reconnect.aborted).toBe(false);
    reconnect.resolve();
    const activeResult = (await activeCall) as any;
    expect(activeResult.isError).not.toBe(true);
    expect(connects).toBe(2);
  });

  it('aborts an unowned first connection when its session shuts down', async () => {
    const connection = abortableDeferred<void>();
    mockConnect = connection.wait;
    await start();

    const call = tools
      .get('computer_use_list_apps')!
      .execute('active', {}, undefined, undefined, mockCtx);
    await connection.started;
    for (const handler of handlers.session_shutdown ?? []) await handler({}, mockCtx);

    expect(connection.aborted).toBe(true);
    const result = (await call) as any;
    expect(result.isError).toBe(true);
  });

  it('keeps and reuses the first connection when its only caller cancels', async () => {
    let connects = 0;
    const connection = abortableDeferred<void>();
    mockConnect = (signal) => {
      connects++;
      return connection.wait(signal);
    };
    await start();

    const controller = new AbortController();
    const listApps = tools.get('computer_use_list_apps')!;
    const call = listApps.execute('cancelled', {}, controller.signal, undefined, mockCtx);
    await connection.started;
    controller.abort(new Error('cancelled by user'));

    await expect(call).rejects.toThrow('[cancelled] The tool call was cancelled.');
    expect(connection.aborted).toBe(false);
    const retryCall = listApps.execute('retry', {}, undefined, undefined, mockCtx);
    connection.resolve();
    const retryResult = (await retryCall) as any;
    expect(retryResult.isError).not.toBe(true);
    expect(connects).toBe(1);
  });

  it('keeps and reuses the permission request when its only caller cancels', async () => {
    let permissionChecks = 0;
    const permission = abortableDeferred<UpstreamResult>();
    mockCallTool = (name, _args, signal) => {
      if (name !== 'check_permissions') {
        return { content: [{ type: 'text', text: 'Action executed.' }] };
      }
      permissionChecks++;
      return permission.wait(signal);
    };
    await start();

    const controller = new AbortController();
    const call = tools
      .get('computer_use_list_apps')!
      .execute('cancelled', {}, controller.signal, undefined, mockCtx);
    await permission.started;
    controller.abort(new Error('cancelled by user'));

    await expect(call).rejects.toThrow('[cancelled] The tool call was cancelled.');
    expect(permission.aborted).toBe(false);
    const retryCall = tools
      .get('computer_use_list_apps')!
      .execute('retry', {}, undefined, undefined, mockCtx);
    permission.resolve({
      content: [{ type: 'text', text: 'Permissions granted.' }],
      structuredContent: { accessibility: true, screen_recording: true },
    });
    const retryResult = (await retryCall) as any;
    expect(retryResult.isError).not.toBe(true);
    expect(permissionChecks).toBe(1);
  });

  it('keeps the permission request while another caller is waiting', async () => {
    const permission = abortableDeferred<UpstreamResult>();
    mockCallTool = (name, _args, signal) => {
      if (name !== 'check_permissions') {
        return { content: [{ type: 'text', text: 'Action executed.' }] };
      }
      return permission.wait(signal);
    };
    await start();

    const controller = new AbortController();
    const listApps = tools.get('computer_use_list_apps')!;
    const cancelledCall = listApps.execute('cancelled', {}, controller.signal, undefined, mockCtx);
    const activeCall = listApps.execute('active', {}, undefined, undefined, mockCtx);
    await permission.started;
    await Promise.resolve();
    controller.abort(new Error('cancelled by user'));

    await expect(cancelledCall).rejects.toThrow('[cancelled] The tool call was cancelled.');
    expect(permission.aborted).toBe(false);
    permission.resolve({
      content: [{ type: 'text', text: 'Permissions granted.' }],
      structuredContent: { accessibility: true, screen_recording: true },
    });
    const activeResult = (await activeCall) as any;
    expect(activeResult.isError).not.toBe(true);
  });

  it('aborts an active permission request when its session shuts down', async () => {
    const permission = abortableDeferred<UpstreamResult>();
    mockCallTool = (name, _args, signal) => {
      if (name !== 'check_permissions') {
        return { content: [{ type: 'text', text: 'Action executed.' }] };
      }
      return permission.wait(signal);
    };
    await start();

    const call = tools
      .get('computer_use_list_apps')!
      .execute('active', {}, undefined, undefined, mockCtx);
    await permission.started;
    for (const handler of handlers.session_shutdown ?? []) await handler({}, mockCtx);

    expect(permission.aborted).toBe(true);
    const result = (await call) as any;
    expect(result.isError).toBe(true);
  });

  it.each([
    'linux',
    'win32',
  ] as const)('registers the bundled %s tools without starting the driver until first use', async (platform) => {
    const connection = abortableDeferred<void>();
    const connects = vi.fn(connection.wait);
    const callTool = vi.fn(mockCallTool);
    mockCallTool = callTool;
    mockConnect = async () => {};
    const requests = vi.mocked(spawn).mock.calls.length;

    await start(undefined, platform);

    expect(tools.has('computer_use_get_guide')).toBe(true);
    expect(tools.has('computer_use_health_report')).toBe(true);
    await tools
      .get('computer_use_tools')!
      .execute('enable', { group: 'diagnostics' }, undefined, undefined, mockCtx);
    expect(callTool).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(requests);
    mockConnect = connects;
    const tool = tools.get('computer_use_get_guide')!;
    const first = tool.execute('first', { topic: 'browser' }, undefined, undefined, mockCtx);
    const second = tool.execute('second', { topic: 'browser' }, undefined, undefined, mockCtx);
    await connection.started;
    connection.resolve();

    for (const result of await Promise.all([first, second])) {
      expect(result).toMatchObject({
        content: [{ type: 'text', text: 'Action executed.' }],
      });
    }
    expect(connects).toHaveBeenCalledTimes(1);
    const probes = callTool.mock.calls
      .filter(([name]) => name === 'check_permissions')
      .map(([, args]) => args);
    expect(probes).toEqual([{}]);
  }, 1_500);

  it.each([
    ['linux', { mode: 'path', binaryPath: '/mock/cua-driver' }],
    ['win32', { mode: 'path', binaryPath: '/mock/cua-driver' }],
    ['linux', { extraArgs: ['--claude-code-compat'] }],
  ] as const)('uses live discovery and the parameterless permission probe on %s with %o', async (platform, config) => {
    let connects = 0;
    let permissionArgs: Record<string, unknown> | undefined;
    mockConnect = async () => {
      connects++;
    };
    mockCallTool = (name, args) => {
      if (name === 'check_permissions') permissionArgs = args;
      return { content: [{ type: 'text', text: 'ok' }] };
    };

    mockLiveTools = [
      { name: 'platform_specific_tool', inputSchema: { type: 'object', properties: {} } },
    ];
    await start(config, platform);

    expect(tools.has('computer_use_platform_specific_tool')).toBe(true);
    expect(connects).toBe(1);
    expect(permissionArgs).toEqual({});
  });

  it('corrects the bundled session limit after live discovery with extra arguments', async () => {
    mockLiveTools = [bundledTools.find((tool) => tool.name === 'list_sessions')!];
    await start({ extraArgs: ['--claude-code-compat'] }, 'linux');

    expect(tools.get('computer_use_list_sessions')?.parameters).toMatchObject({
      properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } },
    });
  });

  it('preserves a custom Driver session limit after live discovery', async () => {
    mockLiveTools = [bundledTools.find((tool) => tool.name === 'list_sessions')!];
    await start({ mode: 'path', binaryPath: '/mock/cua-driver' }, 'linux');

    expect(tools.get('computer_use_list_sessions')?.parameters).toMatchObject({
      properties: { limit: { type: 'integer', minimum: 0, maximum: 4_294_967_295 } },
    });
  });

  it.each([
    null,
    'invalid',
    'cua-driver-rs-v0.66.0',
  ])('preserves the live bundled schema when the version marker is %s', async (tag) => {
    mockVersionTag = tag;
    await start({ extraArgs: ['--claude-code-compat'] }, 'linux');

    expect(tools.get('computer_use_list_sessions')?.parameters).toMatchObject({
      properties: { limit: { type: 'integer', minimum: 0, maximum: 4_294_967_295 } },
    });
  });

  it('corrects the bundled session limit when live discovery recovers', async () => {
    let attempts = 0;
    mockConnect = async () => {
      if (attempts++ === 0) throw new Error('connection refused');
    };
    mockLiveTools = [bundledTools.find((tool) => tool.name === 'list_sessions')!];
    await start({ extraArgs: ['--claude-code-compat'] }, 'linux');

    await tools.get('computer_use_connect')!.execute('retry', {}, undefined, undefined, mockCtx);
    expect(tools.get('computer_use_list_sessions')?.parameters).toMatchObject({
      properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } },
    });
  });

  it('does not register discovered tools when the session closes during the version read', async () => {
    mockManifestJson = null;
    await start(undefined, 'linux');
    const tag = abortableDeferred<string>();
    waitForVersionTag = tag.wait;
    const reconnect = tools.get('computer_use_connect')!;
    const recovery = reconnect.execute('retry', {}, undefined, undefined, mockCtx);
    await tag.started;

    for (const handler of handlers.session_shutdown ?? []) await handler({}, mockCtx);
    tag.resolve('cua-driver-rs-v0.65.0');
    expect(await recovery).toMatchObject({ isError: true });
    expect(tag.aborted).toBe(true);
    expect(tools.has('computer_use_list_sessions')).toBe(false);
  });

  it('can retry a failed bundled connection without replacing its tool definitions', async () => {
    let attempts = 0;
    mockConnect = async () => {
      attempts++;
      if (attempts <= 2) throw new DOMException('connection timed out', 'TimeoutError');
    };
    mockLiveTools = [];

    await start(undefined, 'linux');

    const tool = tools.get('computer_use_get_guide')!;
    const failed = await tool.execute('first', { topic: 'browser' }, undefined, undefined, mockCtx);
    expect(failed).toMatchObject({ isError: true });
    const connect = tools.get('computer_use_connect')!;
    const retry = await connect.execute('retry', {}, undefined, undefined, mockCtx);
    expect(retry).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'driver_preflight_failed' } },
    });
    const connected = await connect.execute('retry-again', {}, undefined, undefined, mockCtx);

    expect(connected).toMatchObject({
      content: [
        {
          type: 'text',
          text: 'Cua Driver connected. Continue with the requested computer_use tool.',
        },
      ],
    });
    expect(tools.get('computer_use_get_guide')).toBe(tool);
    expect(attempts).toBe(3);
  });

  it.each([
    [null, undefined],
    ['{"generatedFrom":"wrong-target","tools":[]}', undefined],
    [null, ['--claude-code-compat']],
    ['{"generatedFrom":"wrong-target","tools":[]}', ['--claude-code-compat']],
  ] as const)('discovers bundled tools when the static catalog is unusable (%s, %j)', async (fixture, extraArgs) => {
    mockManifestJson = fixture;
    const connect = vi.fn(mockConnect);
    mockConnect = connect;
    await start(extraArgs ? { extraArgs } : undefined, 'linux');

    if (extraArgs) {
      expect(tools.get('computer_use_list_sessions')?.parameters).toMatchObject({
        properties: { limit: { minimum: 1, maximum: 100 } },
      });
      return;
    }

    expect(connect).not.toHaveBeenCalled();
    expect(tools.has('computer_use_get_guide')).toBe(false);

    const result = await tools
      .get('computer_use_connect')!
      .execute('recover', {}, undefined, undefined, mockCtx);
    expect(result).toMatchObject({ details: { registered_tools: bundledTools.length } });
    expect(tools.has('computer_use_get_guide')).toBe(true);
    expect(tools.get('computer_use_list_sessions')?.parameters).toMatchObject({
      properties: { limit: { minimum: 1, maximum: 100 } },
    });
    expect(connect).toHaveBeenCalledOnce();
  });

  it('registers only a recovery contract after failed platform discovery', async () => {
    let attempts = 0;
    mockConnect = async () => {
      attempts++;
      if (attempts === 1) throw new Error('connection refused');
    };
    mockLiveTools = [
      {
        name: 'platform_specific_tool',
        description: 'Live platform contract',
        inputSchema: { type: 'object', properties: {} },
      },
    ];

    await start({ mode: 'path', binaryPath: '/mock/cua-driver' }, 'linux');

    expect(tools.has('computer_use_click')).toBe(false);
    expect(tools.has('computer_use_connect')).toBe(true);
    expect(commands.has('computer-use-connect')).toBe(true);
    expect(notify).toHaveBeenCalledWith(
      'pi-computer-use: driver unavailable; use computer_use_connect to retry discovery.',
      'warning',
    );

    const result = (await tools
      .get('computer_use_connect')!
      .execute('retry', {}, undefined, undefined, mockCtx)) as any;
    expect(result.content[0].text).toContain('1 platform tools');
    expect(tools.has('computer_use_platform_specific_tool')).toBe(true);
  });

  it('forwards image content, structured output, and cancellation', async () => {
    await start();
    mockCallTool = (name) =>
      name === 'check_permissions'
        ? {
            content: [{ type: 'text', text: 'Permissions granted.' }],
            structuredContent: { accessibility: true, screen_recording: true },
          }
        : {
            content: [
              { type: 'image', data: 'image-base64', mimeType: 'image/png' },
              { type: 'text', text: 'window state' },
            ],
            structuredContent: {
              snapshot_id: 'snapshot-1',
              elements: [{ element_token: 'token-1' }],
            },
          };
    const controller = new AbortController();

    const result = (await tools
      .get('computer_use_get_window_state')!
      .execute('id', { pid: 1, window_id: 2 }, controller.signal, undefined, mockCtx)) as any;

    const imageItems = result.content.filter((item: any) => item.type === 'image');
    expect(imageItems).toEqual([{ type: 'image', data: 'image-base64', mimeType: 'image/png' }]);
    const texts = result.content
      .filter((item: any) => item.type === 'text')
      .map((item: any) => item.text);
    expect(texts).toContain('window state');
    expect(texts.join('\n')).toContain('snapshot_id=snapshot-1');
    expect(result.details.snapshot_id).toBe('snapshot-1');
    expect(lastRequestOptions?.signal).toBeInstanceOf(AbortSignal);
    controller.abort();
    expect((lastRequestOptions?.signal as AbortSignal).aborted).toBe(true);
  });

  it.each([
    ['run_script', 125_000],
    ['run_steps', 65_000],
  ] as const)('allows the full %s runtime while preserving cancellation', async (name, timeout) => {
    enableAutomation();
    await start({ confirmAppLaunch: false, confirmDangerousActions: false });
    const controller = new AbortController();
    await tools
      .get(`computer_use_${name}`)!
      .execute('id', {}, controller.signal, undefined, mockCtx);
    expect(lastRequestOptions).toMatchObject({ signal: expect.any(AbortSignal), timeout });
    controller.abort();
    expect((lastRequestOptions?.signal as AbortSignal).aborted).toBe(true);
  });

  it('times out a named call before dispatch without aborting the shared proxy startup', async () => {
    enableAutomation();
    await start();
    await tools
      .get('computer_use_list_windows')!
      .execute('warmup', {}, undefined, undefined, mockCtx);

    const deadline = new AbortController();
    const timeout = AbortSignal.timeout;
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 65_000 ? deadline.signal : timeout(ms),
    );
    const connection = abortableDeferred<void>();
    mockConnect = connection.wait;
    const dispatch = vi.fn<typeof mockCallTool>(() => ({
      content: [{ type: 'text', text: 'Action executed.' }],
    }));
    mockCallTool = dispatch;

    const args = { session: 'browser' };
    const first = tools
      .get('computer_use_run_steps')!
      .execute('first', args, undefined, undefined, mockCtx);
    await connection.started;
    const second = tools
      .get('computer_use_list_windows')!
      .execute('second', args, undefined, undefined, mockCtx);
    deadline.abort(new DOMException('deadline elapsed', 'TimeoutError'));
    try {
      expect(await first).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'driver_preflight_failed' } },
      });
      expect(connection.aborted).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      connection.resolve();
      await second;
    }
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(
      'list_windows',
      args,
      expect.any(AbortSignal),
      lastTransport,
    );
  });

  it('reports an unknown outcome without encouraging replay when an action response is lost', async () => {
    await start();
    await tools.get('computer_use_list_apps')!.execute('warmup', {}, undefined, undefined, mockCtx);
    const dispatch = vi.fn(() => {
      throw new Error('response lost after delivery: private upstream details');
    });
    mockCallTool = dispatch;

    const result = (await tools
      .get('computer_use_type_text')!
      .execute(
        'id',
        { element_token: 's1:1', text: 'Hello' },
        undefined,
        undefined,
        mockCtx,
      )) as any;

    expect(dispatch).toHaveBeenCalledOnce();
    expect(result.isError).toBe(true);
    const text = result.content.map((item: { text: string }) => item.text).join('\n');
    expect(text).toMatch(/execution outcome is unknown/i);
    expect(text).toContain('Read the current target state before retrying any action');
    expect(text).not.toContain('retry the tool');
    expect(text).not.toContain('Failed to connect');
    expect(text).toContain('Cause: response lost after delivery: private upstream details');
    expect(notify).toHaveBeenCalledWith(expect.not.stringContaining('cannot connect'), 'warning');
  });

  it.each([
    'timer',
    'clock',
    'shutdown',
  ])('does not send a waiting action after %s', async (reason) => {
    enableAutomation();
    await start({ confirmAppLaunch: false });
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout;
    const running = abortableDeferred<UpstreamResult>();
    const dispatch = vi.fn<typeof mockCallTool>((name, _args, signal) =>
      name === 'run_script' ? running.wait(signal) : { content: [] },
    );
    await tools
      .get('computer_use_list_windows')!
      .execute('warmup', {}, undefined, undefined, mockCtx);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 60_000 ? deadline.signal : timeout(ms),
    );
    let now = performance.now();
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    mockCallTool = dispatch;
    const execute = (name: string, args: Record<string, unknown>) =>
      tools.get(`computer_use_${name}`)!.execute(name, args, undefined, undefined, mockCtx);
    const script = execute('run_script', {});
    await running.started;
    const queuedInput = execute('type_text', { pid: 1, text: 'test' });
    let shutdown: Promise<unknown> | undefined;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (reason === 'clock') {
        now += 60_001;
        running.resolve({ content: [] });
      } else if (reason === 'shutdown') {
        shutdown = Promise.all(
          (handlers.session_shutdown ?? []).map((handler) => handler({}, mockCtx)),
        );
      } else {
        deadline.abort(new DOMException('deadline elapsed', 'TimeoutError'));
      }
      expect(await queuedInput).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'driver_preflight_failed' } },
      });
      expect(dispatch.mock.calls.map(([name]) => name)).toEqual(['run_script']);
      expect(closeCount).toBe(reason === 'shutdown' ? 1 : 0);
    } finally {
      running.resolve({ content: [] });
      await script;
      await shutdown;
    }
  });

  it('closes only the proxy whose in-flight action timed out', async () => {
    enableAutomation();
    await start({ confirmAppLaunch: false });
    const execute = (name: string, args: Record<string, unknown>) =>
      tools.get(`computer_use_${name}`)!.execute(name, args, undefined, undefined, mockCtx);
    await execute('list_windows', {});
    const implicit = lastTransport;
    const args = { session: 'browser' };
    await execute('list_windows', args);
    const named = lastTransport;
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout;
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 125_000 ? deadline.signal : timeout(ms),
    );
    const running = abortableDeferred<UpstreamResult>();
    const dispatch = vi.fn<typeof mockCallTool>((name, _args, signal) =>
      name === 'run_script' ? running.wait(signal) : { content: [] },
    );
    mockCallTool = dispatch;
    const script = execute('run_script', args);
    await running.started;
    const closing = abortableDeferred<void>();
    mockClose = closing.wait;
    try {
      deadline.abort(new DOMException('deadline elapsed', 'TimeoutError'));
      await closing.started;
      const result = await script;
      expect(result).toMatchObject({ isError: true });
      expect(JSON.stringify(result)).toMatch(/execution outcome is unknown/i);
      expect(closeCount).toBe(1);
      await execute('list_windows', {});
      expect(dispatch).toHaveBeenLastCalledWith(
        'list_windows',
        {},
        expect.any(AbortSignal),
        implicit,
      );
    } finally {
      closing.resolve();
    }
    await execute('list_windows', args);
    expect(lastTransport).not.toBe(named);
  });

  it.each([
    { status: 'running', stderr: null, stopped: false },
    { status: 'starting', stderr: 'Cua Driver daemon is starting\n', stopped: false },
    { status: 'stopped', stderr: 'Cua Driver daemon is not running\n', stopped: true },
    {
      status: 'stale socket',
      stderr:
        'Cua Driver daemon is not running\n  stale socket file: /tmp/driver.sock (the next launch clears it)\n',
      stopped: true,
    },
  ])('reconnects after the MCP transport closes (daemon status: $status)', async ({
    stderr,
    stopped,
  }) => {
    let connects = 0;
    mockConnect = async () => {
      connects++;
    };
    await start();
    await tools
      .get('computer_use_type_text')!
      .execute('id', { pid: 1, text: 'test' }, undefined, undefined, mockCtx);
    const originalArgs = lastTransportOptions?.args;
    lastTransport?.onclose?.();
    if (stderr) {
      vi.mocked(execFile).mockImplementationOnce((...args) => {
        const callback = args.at(-1);
        if (typeof callback === 'function') {
          callback(
            Object.assign(new Error('daemon status failed'), {
              stderr,
            }),
            '',
            '',
          );
        }
        return {} as ReturnType<typeof execFile>;
      });
    }

    await tools
      .get('computer_use_type_text')!
      .execute('id', { pid: 1, text: 'test' }, undefined, undefined, mockCtx);

    expect(connects).toBe(2);
    if (stopped) expect(lastTransportOptions?.args).not.toEqual(originalArgs);
    else expect(lastTransportOptions?.args).toEqual(originalArgs);
  });

  it('keeps the named proxy connected when the untagged proxy closes', async () => {
    const calls = vi.fn<typeof mockCallTool>(() => ({
      content: [{ type: 'text', text: 'Action executed.' }],
    }));
    mockCallTool = calls;
    await start();

    const listWindows = tools.get('computer_use_list_windows')!;
    const list = (args: Record<string, unknown>) =>
      listWindows.execute('list', args, undefined, undefined, mockCtx);

    await list({});
    const implicit = lastTransport;
    const implicitArgs = lastTransportOptions?.args;
    await Promise.all([list({ session: 'browser' }), list({ session: 'other' })]);
    const named = lastTransport;

    expect(named).not.toBe(implicit);
    expect(lastTransportOptions?.args).toEqual(implicitArgs);
    expect(calls.mock.calls.filter(([name]) => name === 'list_windows')).toEqual([
      ['list_windows', {}, expect.any(AbortSignal), implicit],
      ['list_windows', { session: 'browser' }, expect.any(AbortSignal), named],
      ['list_windows', { session: 'other' }, expect.any(AbortSignal), named],
    ]);

    implicit?.onclose?.();
    await list({ session: 'browser' });
    expect(calls).toHaveBeenLastCalledWith(
      'list_windows',
      { session: 'browser' },
      expect.any(AbortSignal),
      named,
    );
    expect(lastTransportOptions?.args).toEqual(implicitArgs);
    expect(closeCount).toBe(1);
    const driverCalls = vi.mocked(execFile).mock.calls.length;
    await list({ session: '' });
    expect(lastTransport).not.toBe(named);
    expect(lastTransportOptions?.args).toEqual(implicitArgs);
    expect(vi.mocked(execFile).mock.calls).toHaveLength(driverCalls);
  });

  it('lists sessions from both proxies with one page limit and keeps listing after implicit end', async () => {
    await start();
    const execute = (name: string, args: Record<string, unknown> = {}) =>
      tools.get(`computer_use_${name}`)!.execute(name, args, undefined, undefined, mockCtx);
    await execute('list_windows');
    const implicit = lastTransport;
    let ended = false;
    const listings = vi.fn<typeof mockCallTool>((name, args, _signal, transport) => {
      if (name !== 'list_sessions') return { content: [] };
      if (transport === implicit && ended) {
        return {
          isError: true,
          structuredContent: { code: 'tool_invocation_failed' },
          content: [
            {
              type: 'text',
              text: "session has ended; tool call 'list_sessions' was rejected. Call start_session without a session label to start a new unnamed session.",
            },
          ],
        };
      }
      const sessions = (transport === implicit ? [null] : ['first', 'second', 'third']).map(
        (session) => ({ session, state: 'active' }),
      );
      const start = args.cursor === 'o:1' ? 1 : args.cursor === 'o:2' ? 2 : 0;
      const end = start + Number(args.limit ?? 50);
      return {
        structuredContent: {
          sessions: sessions.slice(start, end),
          next_cursor: end < sessions.length ? `o:${end}` : null,
        },
      };
    });
    mockCallTool = listings;
    const list = async (args: Record<string, unknown> = {}) =>
      (
        (await execute('list_sessions', args)) as {
          details: { sessions: { session: string | null }[]; next_cursor: string | null };
        }
      ).details;

    expect((await list()).sessions).toEqual([{ session: null, state: 'active' }]);
    expect(lastTransport).toBe(implicit);
    await execute('list_windows', { session: 'first' });

    const first = await list({ limit: 2 });
    expect(first.sessions.map(({ session }) => session)).toEqual([null, 'first']);
    expect(first.next_cursor).toEqual(expect.any(String));
    const next = await list({ limit: 2, cursor: first.next_cursor });
    expect(next.sessions.map(({ session }) => session)).toEqual(['second', 'third']);
    expect(next.next_cursor).toBeNull();
    const boundary = await list({ limit: 1 });
    expect(boundary.sessions.map(({ session }) => session)).toEqual([null]);
    expect((await list({ limit: 1, cursor: boundary.next_cursor })).sessions[0]?.session).toBe(
      'first',
    );

    ended = true;
    expect((await list()).sessions.map(({ session }) => session)).toEqual([
      'first',
      'second',
      'third',
    ]);
    implicit?.onclose?.();
    const reconnect = vi.fn(async () => {
      throw new Error('implicit proxy unavailable');
    });
    mockConnect = reconnect;
    expect((await list()).sessions.map(({ session }) => session)).toEqual([
      'first',
      'second',
      'third',
    ]);
    expect(reconnect).not.toHaveBeenCalled();
  });

  it.each([
    false,
    true,
  ])('rejects an unavailable named cursor without using either proxy (warm: %s)', async (warm) => {
    const dispatch = vi.fn<typeof mockCallTool>(() => ({ content: [] }));
    mockCallTool = dispatch;
    const connect = vi.fn(async () => {});
    mockConnect = connect;
    await start();
    if (warm) {
      await tools
        .get('computer_use_list_windows')!
        .execute('warmup', {}, undefined, undefined, mockCtx);
      lastTransport?.onclose?.();
    }
    connect.mockClear();
    dispatch.mockClear();

    const result = await tools
      .get('computer_use_list_sessions')!
      .execute('resume', { cursor: 'named:o:1' }, undefined, undefined, mockCtx);
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: { code: 'invalid_cursor', recovery: expect.stringContaining('without cursor') },
      },
    });
    expect(connect).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'macOS ordinary tools',
      config: undefined,
      platform: 'darwin',
      tool: 'computer_use_list_apps',
      params: {},
    },
    {
      label: 'macOS vision tools',
      config: { visionModel: { provider: 'openai', model: 'gpt-4o' } },
      platform: 'darwin',
      tool: 'computer_use_analyze_screenshot',
      params: { pid: 1, window_id: 2 },
    },
    {
      label: 'Linux ordinary tools',
      config: undefined,
      platform: 'linux',
      tool: 'computer_use_list_apps',
      params: {},
    },
  ])('lets one caller cancel without aborting a shared $label reconnect', async (testCase) => {
    let connects = 0;
    mockConnect = async () => {
      connects++;
    };
    mockCallTool = (name) =>
      name === 'check_permissions'
        ? {
            content: [{ type: 'text', text: 'Permissions granted.' }],
            structuredContent: { accessibility: true, screen_recording: true },
          }
        : name === 'get_window_state'
          ? {
              content: [{ type: 'image', data: 'image-base64', mimeType: 'image/png' }],
            }
          : { content: [{ type: 'text', text: 'Action executed.' }] };
    await start(testCase.config, testCase.platform);

    const tool = tools.get(testCase.tool)!;
    await tool.execute('warmup', testCase.params, undefined, undefined, mockCtx);

    let disconnectBeforeCall = true;
    const callToolSpy = vi
      .spyOn(CuaDriverClient.prototype, 'callTool')
      .mockImplementation(function (this: InstanceType<typeof CuaDriverClient>, ...args) {
        if (disconnectBeforeCall) {
          disconnectBeforeCall = false;
          lastTransport?.onclose?.();
        }
        return originalCallTool.apply(this, args);
      });
    const reconnect = abortableDeferred<void>();
    mockConnect = (signal) => {
      connects++;
      return reconnect.wait(signal);
    };

    const controller = new AbortController();
    const cancelledCall = tool.execute(
      'cancelled',
      testCase.params,
      controller.signal,
      undefined,
      mockCtx,
    );
    const activeCall = tool.execute('active', testCase.params, undefined, undefined, mockCtx);
    await reconnect.started;
    controller.abort(new Error('cancelled by user'));

    await expect(cancelledCall).rejects.toThrow('[cancelled] The tool call was cancelled.');
    expect(reconnect.aborted).toBe(false);
    reconnect.resolve();
    const activeResult = (await activeCall) as any;
    expect(activeResult.isError).not.toBe(true);
    expect(connects).toBe(2);
    callToolSpy.mockRestore();
  });

  it('preserves AbortSignal cancellation instead of rewriting it as a connection error', async () => {
    await start();
    const controller = new AbortController();
    controller.abort(new Error('cancelled by user'));
    mockCallTool = () => {
      throw new Error('transport aborted');
    };

    await expect(
      tools
        .get('computer_use_type_text')!
        .execute('id', { pid: 1, text: 'test' }, controller.signal, undefined, mockCtx),
    ).rejects.toThrow('[cancelled] The tool call was cancelled.');
  });

  it('returns platform guidance for permission errors', async () => {
    await start();
    mockCallTool = (name) =>
      name === 'check_permissions'
        ? {
            content: [{ type: 'text', text: 'Permissions granted.' }],
            structuredContent: { accessibility: true, screen_recording: true },
          }
        : {
            content: [{ type: 'text', text: 'ax_not_granted: permission denied' }],
            isError: true,
          };

    const result = (await tools
      .get('computer_use_type_text')!
      .execute('id', { pid: 1 }, undefined, undefined, mockCtx)) as any;

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Accessibility permission not granted');
  });

  it('confirms each app target once before launching it', async () => {
    await start();

    const launch = tools.get('computer_use_launch_app')!;
    await launch.execute(
      'first',
      { bundle_id: 'com.apple.TextEdit' },
      undefined,
      undefined,
      mockCtx,
    );
    await launch.execute(
      'second',
      { bundle_id: 'com.apple.TextEdit' },
      undefined,
      undefined,
      mockCtx,
    );

    expect(mockCtx.ui.confirm).toHaveBeenCalledTimes(1);
    expect(mockCtx.ui.confirm).toHaveBeenCalledWith(
      'Allow computer use?',
      expect.stringContaining('com.apple.TextEdit'),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('prompts again when launch arguments change for the same app', async () => {
    await start();
    const launch = tools.get('computer_use_launch_app')!;
    await launch.execute(
      'first',
      { bundle_id: 'com.apple.Safari', url: 'https://example.com/a' },
      undefined,
      undefined,
      mockCtx,
    );
    await launch.execute(
      'second',
      { bundle_id: 'com.apple.Safari', url: 'https://example.com/b' },
      undefined,
      undefined,
      mockCtx,
    );
    expect(mockCtx.ui.confirm).toHaveBeenCalledTimes(2);
  });

  it('previews optional extensions freely but gates installation on user confirmation', async () => {
    await start();
    const invoked: string[] = [];
    mockCallTool = (name) => {
      invoked.push(name);
      return { content: [{ type: 'text', text: 'plan' }] };
    };
    const install = tools.get('computer_use_install_extension')!;
    await install.execute('preview', { name: 'perception' }, undefined, undefined, mockCtx);
    expect(mockCtx.ui.confirm).not.toHaveBeenCalled();
    expect(invoked).toContain('install_extension');
    invoked.length = 0;
    mockCtx.ui.confirm.mockResolvedValueOnce(false);

    const denied = await install.execute(
      'install',
      { name: 'perception', confirm: true },
      undefined,
      undefined,
      mockCtx,
    );
    expect(denied).toMatchObject({ isError: true });
    expect(mockCtx.ui.confirm).toHaveBeenCalledOnce();
    expect(invoked).not.toContain('install_extension');

    const nonInteractive = await install.execute(
      'headless',
      { name: 'perception', confirm: true },
      undefined,
      undefined,
      { ...mockCtx, hasUI: false },
    );
    expect(nonInteractive).toMatchObject({ isError: true });
    expect(invoked).not.toContain('install_extension');
    const approved = await install.execute(
      'approved',
      { name: 'perception', confirm: true },
      undefined,
      undefined,
      mockCtx,
    );
    expect(approved).not.toMatchObject({ isError: true });
    expect(invoked).toContain('install_extension');
  });

  it('requires confirmation and a cwd-contained output for trajectory recording', async () => {
    let invoked = false;
    let recordingArgs: Record<string, unknown> | undefined;
    await start();
    mockCallTool = (name, args) => {
      if (name === 'start_recording') {
        invoked = true;
        recordingArgs = args;
      }
      return { content: [{ type: 'text', text: 'recording' }] };
    };
    mockCtx.ui.confirm.mockResolvedValueOnce(false);

    await tools
      .get('computer_use_start_recording')!
      .execute('record', { output_dir: `${mockCtx.cwd}/recording` }, undefined, undefined, mockCtx);
    expect(mockCtx.ui.confirm).toHaveBeenCalledOnce();
    expect(invoked).toBe(false);

    mockCtx.ui.confirm.mockClear();
    await tools
      .get('computer_use_start_recording')!
      .execute('outside', { output_dir: '/var/tmp/recording' }, undefined, undefined, mockCtx);
    expect(mockCtx.ui.confirm).not.toHaveBeenCalled();
    expect(invoked).toBe(false);

    mockCtx.ui.confirm.mockResolvedValueOnce(true);
    await tools
      .get('computer_use_start_recording')!
      .execute('inside', { output_dir: `${mockCtx.cwd}/recording` }, undefined, undefined, mockCtx);
    expect(mockCtx.ui.confirm).toHaveBeenCalledOnce();
    expect(invoked).toBe(true);
    expect(recordingArgs?.output_dir).toBe(join(await realpath(mockCtx.cwd), 'recording'));
  });

  it('rejects a recording output symlink that escapes cwd', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'pi-computer-use-recording-'));
    const outside = await mkdtemp(join(tmpdir(), 'pi-computer-use-recording-outside-'));
    const previousCwd = mockCtx.cwd;
    try {
      await symlink(outside, join(cwd, 'recording'), 'dir');
      mockCtx.cwd = cwd;
      let invoked = false;
      await start();
      mockCallTool = () => {
        invoked = true;
        return { content: [{ type: 'text', text: 'recording' }] };
      };

      await tools
        .get('computer_use_start_recording')!
        .execute('record', { output_dir: join(cwd, 'recording') }, undefined, undefined, mockCtx);

      expect(mockCtx.ui.confirm).not.toHaveBeenCalled();
      expect(invoked).toBe(false);
    } finally {
      mockCtx.cwd = previousCwd;
      await rm(cwd, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  describe('recording output revalidation', () => {
    let cwd: string;
    let movedCwd: string;
    let outside: string;
    let previousCwd: string;

    beforeEach(async () => {
      cwd = await mkdtemp(join(tmpdir(), 'pi-computer-use-recording-'));
      movedCwd = `${cwd}-moved`;
      outside = await mkdtemp(join(tmpdir(), 'pi-computer-use-recording-outside-'));
      previousCwd = mockCtx.cwd;
      mockCtx.cwd = cwd;
    });

    afterEach(async () => {
      mockCtx.cwd = previousCwd;
      await rm(cwd, { recursive: true, force: true });
      await rm(movedCwd, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    });

    it.each([
      'output directory',
      'workspace root',
    ] as const)('rejects %s replacement during confirmation', async (replacement) => {
      const outputDir = join(cwd, 'recording');
      let invoked = false;
      await start();
      mockCallTool = () => {
        invoked = true;
        return { content: [{ type: 'text', text: 'recording' }] };
      };
      mockCtx.ui.confirm.mockImplementationOnce(async () => {
        if (replacement === 'output directory') {
          await symlink(outside, outputDir, 'dir');
        } else {
          await rename(cwd, movedCwd);
          await symlink(outside, cwd, 'dir');
        }
        return true;
      });

      await tools
        .get('computer_use_start_recording')!
        .execute('record', { output_dir: outputDir }, undefined, undefined, mockCtx);

      expect(mockCtx.ui.confirm).toHaveBeenCalledOnce();
      expect(invoked).toBe(false);
    });
  });

  it('keeps recording output containment enabled when confirmations are disabled', async () => {
    let invoked = false;
    await start({ confirmDangerousActions: false });
    mockCallTool = () => {
      invoked = true;
      return { content: [{ type: 'text', text: 'recording' }] };
    };

    const result = (await tools
      .get('computer_use_start_recording')!
      .execute(
        'outside',
        { output_dir: '/var/tmp/recording' },
        undefined,
        undefined,
        mockCtx,
      )) as any;

    expect(invoked).toBe(false);
    expect(result.isError).toBe(true);
  });

  it('allows a dot-prefixed recording directory inside cwd', async () => {
    let recordingArgs: Record<string, unknown> | undefined;
    await start({ confirmDangerousActions: false });
    mockCallTool = (_name, args) => {
      recordingArgs = args;
      return { content: [{ type: 'text', text: 'recording' }] };
    };

    await tools
      .get('computer_use_start_recording')!
      .execute(
        'inside',
        { output_dir: join(mockCtx.cwd, '..recording') },
        undefined,
        undefined,
        mockCtx,
      );

    expect(mockCtx.ui.confirm).toHaveBeenCalledOnce();
    expect(recordingArgs?.output_dir).toBe(join(await realpath(mockCtx.cwd), '..recording'));
  });

  it('still confirms recording when dangerous-action confirmations are disabled', async () => {
    let invoked = false;
    await start({ confirmDangerousActions: false });
    mockCtx.ui.confirm.mockResolvedValueOnce(false);
    mockCallTool = () => {
      invoked = true;
      return { content: [{ type: 'text', text: 'recording' }] };
    };

    await tools
      .get('computer_use_start_recording')!
      .execute(
        'inside',
        { output_dir: join(mockCtx.cwd, 'recording') },
        undefined,
        undefined,
        mockCtx,
      );

    expect(mockCtx.ui.confirm).toHaveBeenCalledOnce();
    expect(invoked).toBe(false);
  });

  it.each([
    ['click', { delivery_mode: 'foreground', pid: 7, window_id: 8 }],
    ['drag', { scope: 'desktop' }],
    ['move_cursor', { target: { kind: 'desktop', display_id: 'primary' } }],
    ['type_text', { delivery_mode: 'foreground', text: 'private' }],
    ['invoke_menu', { delivery_mode: 'foreground' }],
    ['bring_to_front', { pid: 7 }],
    ['escalate_session', {}],
    ['run_steps', { foreground_fallback: true, steps: [] }],
    ['run_steps', { steps: [{ click: { scope: 'desktop' } }] }],
    ['run_steps', { steps: [{ tool: 'click', args: { delivery_mode: 'foreground' } }] }],
    ['run_script', { script: 'await cua.click({})' }],
    ['replay_trajectory', { dir: '/tmp/test' }],
  ] as const)('refuses unattended physical input through %s before connecting', async (name, args) => {
    await start({ toolProfile: 'full', confirmDangerousActions: false, confirmAppLaunch: false });
    const dispatch = vi.fn(() => ({ content: [] }));
    mockCallTool = dispatch;
    const result = await tools
      .get(`computer_use_${name}`)!
      .execute('id', args, undefined, undefined, { ...mockCtx, hasUI: false });
    expect(dispatch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).toContain('handover_required');
    expect(mockCtx.ui.confirm).not.toHaveBeenCalled();
  });

  it('blocks queued input after losing the result of a dispatched write', async () => {
    await start({ toolProfile: 'full' });
    const run = () =>
      tools
        .get('computer_use_set_value')!
        .execute('id', { pid: 7, window_id: 8, value: 'Auto' }, undefined, undefined, mockCtx);
    const dispatch = vi.fn(() => {
      throw new Error('connection lost');
    });
    mockCallTool = (name) => (name === 'check_permissions' ? { content: [] } : dispatch());
    expect(await run()).toMatchObject({ isError: true });
    expect(await run()).toMatchObject({ structuredContent: { error: { code: 'input_paused' } } });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['input_paused', 'input_paused'],
    ['user_takeover', 'input_interrupted'],
  ])('honors bundled Driver %s without starting a second desktop probe', async (code, expected) => {
    await start({ toolProfile: 'full' });
    const run = () =>
      tools
        .get('computer_use_set_value')!
        .execute('id', { pid: 7, window_id: 8, value: 'Auto' }, undefined, undefined, mockCtx);
    const dispatch = vi.fn(() => ({ isError: true, structuredContent: { code } }));
    mockCallTool = (name) => (name === 'check_permissions' ? { content: [] } : dispatch());
    vi.mocked(execFile).mockClear();
    expect(await run()).toMatchObject({ structuredContent: { error: { code: expected } } });
    expect(await run()).toMatchObject({ structuredContent: { error: { code: 'input_paused' } } });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(execFile).mock.calls.some(([path]) => path === '/usr/bin/osascript')).toBe(
      false,
    );
  });

  it.each([
    'busy',
    'unknown',
  ])('blocks queued input until a fresh observation when user activity is %s', async (activity) => {
    await start({ mode: 'path', binaryPath: '/opt/custom-driver', toolProfile: 'full' });
    const target = { pid: 7, window_id: 8 };
    const writes: string[] = [];
    mockCallTool = (name) => {
      if (name === 'get_window_state')
        return { structuredContent: { ...target, window_title: 'Editor', snapshot_id: 's1' } };
      if (name !== 'check_permissions') writes.push(name);
      return { content: [] };
    };
    const run = (name: string, args = {}) =>
      tools
        .get(`computer_use_${name}`)!
        .execute('id', { ...target, ...args }, undefined, undefined, mockCtx);
    await run('get_window_state');
    vi.mocked(execFile).mockImplementationOnce(probeResult(activity));
    expect(await run('set_value', { element_token: 's1:1', value: 'Auto' })).toMatchObject({
      isError: true,
    });
    for (const name of ['type_text', 'press_key', 'hotkey', 'scroll', 'click'])
      expect(await run(name, { element_token: 's1:1' })).toMatchObject({ isError: true });
    expect(writes).toEqual([]);
    await run('get_window_state');
    expect(writes).toEqual([]);
    for (const handle of handlers.input ?? []) await handle({ source: 'extension' }, mockCtx);
    await run('get_window_state');
    expect(await run('type_text', { text: 'queued' })).toMatchObject({ isError: true });
    for (const source of ['interactive', 'rpc']) {
      for (const handle of handlers.input ?? [])
        await handle({ source, text: 'Did it submit?' }, mockCtx);
      await run('get_window_state');
      expect(await run('type_text', { text: 'queued' })).toMatchObject({ isError: true });
    }
    const earlierRead = run('get_window_state');
    await commands.get('computer-use-resume')!.handler('', mockCtx);
    await earlierRead;
    expect(await run('type_text', { text: 'queued' })).toMatchObject({ isError: true });
    await run('get_window_state');
    expect(await run('press_key', { locked_input: true })).toMatchObject({ isError: true });
    await run('type_text', { text: 'new' });
    expect(writes).toEqual(['type_text']);
  });

  it.each([
    ['launch_app', '103 4 12'],
    ['set_value', '101 5 12'],
    ['set_value', 'unknown'],
  ])('pauses after %s even when the driver reports successful background delivery (%s)', async (name, after) => {
    await start({ mode: 'path', binaryPath: '/opt/custom-driver', confirmAppLaunch: false });
    const calls: string[] = [];
    mockCallTool = (tool) => {
      if (tool !== 'check_permissions') calls.push(tool);
      return { structuredContent: { self_activation_suppressed: true } };
    };
    const run = (tool: string) =>
      tools
        .get('computer_use_' + tool)!
        .execute(
          'id',
          tool === 'launch_app' ? { name: 'Editor' } : { pid: 7, window_id: 8 },
          undefined,
          undefined,
          mockCtx,
        );
    await run('list_windows');
    calls.length = 0;
    vi.mocked(execFile)
      .mockImplementationOnce(probeResult('101 4 12'))
      .mockImplementationOnce(probeResult(after));
    expect(await run(name)).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'input_interrupted' } },
    });
    expect(mockCtx.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/pause/i), 'warning');
    expect(await run('type_text')).toMatchObject({ isError: true });
    expect(calls).toEqual([name]);
  });

  it('warns and stops when a background launch reports failed focus suppression', async () => {
    await start({ confirmAppLaunch: false }, 'linux');
    mockCallTool = () => ({ structuredContent: { self_activation_suppressed: false } });
    const launch = tools.get('computer_use_launch_app')!;
    expect(
      await launch.execute('id', { name: 'Editor' }, undefined, undefined, mockCtx),
    ).toMatchObject({ isError: true, structuredContent: { error: { code: 'input_interrupted' } } });
    expect(mockCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining('self_activation_suppressed=false'),
      'warning',
    );
  });

  it('honors a Driver takeover during an approved batch and stops subsequent input', async () => {
    enableAutomation();
    await start({ toolProfile: 'full' }, 'linux');
    mockCtx.ui.confirm.mockResolvedValue(true);
    const calls: string[] = [];
    mockCallTool = (name) => {
      if (name !== 'check_permissions') calls.push(name);
      return {
        isError: true,
        structuredContent: {
          failed_step: 1,
          steps: [{ ok: true }, { ok: false, code: 'user_takeover', message: 'Stopped' }],
        },
      };
    };
    const run = (name: string) =>
      tools.get('computer_use_' + name)!.execute('id', {}, undefined, undefined, mockCtx);
    expect(await run('run_steps')).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'input_interrupted',
          message: expect.stringContaining('step 2. Driver reported 1 successful'),
          cause: { message: 'Stopped' },
        },
      },
    });
    expect(await run('press_key')).toMatchObject({ isError: true });
    expect(calls).toEqual(['run_steps']);
  });

  it('never dispatches an unbound click even after a valid read and user consent', async () => {
    await start({ toolProfile: 'full', confirmDangerousActions: false });
    const target = { pid: 7, window_id: 8 };
    const writes: unknown[] = [];
    mockCallTool = (name, args) => {
      if (name === 'get_window_state')
        return { structuredContent: { ...target, window_title: 'Editor', snapshot_id: 's1' } };
      if (name === 'list_windows')
        return { structuredContent: { windows: [{ ...target, title: 'Editor' }] } };
      if (name !== 'check_permissions') writes.push(args);
      return { content: [] };
    };
    mockCtx.ui.confirm.mockResolvedValue(true);
    const run = (name: string, args: Record<string, unknown>) =>
      tools.get(`computer_use_${name}`)!.execute('id', args, undefined, undefined, mockCtx);
    const click = { ...target, element_token: 's1:1' };
    for (const extra of [
      { x: 1, y: 2 },
      { button: 'middle' },
      { modifier: 'cmd' },
      { count: 2 },
      { delivery_mode: 'foreground' },
      { element_token: 's2:1' },
      { window_id: 9 },
      { session: 'other' },
    ]) {
      await run('get_window_state', target);
      expect(await run('click', { ...click, ...extra })).toMatchObject({ isError: true });
    }
    for (const name of [
      'drag',
      'double_click',
      'right_click',
      'run_steps',
      'run_script',
      'replay_trajectory',
    ]) {
      expect(await run(name, target)).toMatchObject({ isError: true });
    }
    expect(writes).toEqual([]);
    await run('get_window_state', target);
    await run('click', click);
    expect(writes).toEqual([{ ...click, delivery_mode: 'background' }]);
    expect(await run('click', click)).toMatchObject({ isError: true });
    await run('get_window_state', target);
    expect(await run('double_click', click)).toMatchObject({ isError: true });
    expect(await run('right_click', { ...click, modifier: 'cmd' })).toMatchObject({
      isError: true,
    });
    expect(await run('type_text', { ...target, x: 1, y: 2, text: 'test' })).toMatchObject({
      isError: true,
    });
    await run('right_click', click);
    expect(writes).toEqual(Array(2).fill({ ...click, delivery_mode: 'background' }));
    expect(mockCtx.ui.confirm).not.toHaveBeenCalled();
  });

  it('requires fresh handover for each foreground key and rejects window drift during approval', async () => {
    await start({ confirmDangerousActions: false });
    let title = 'Order Form';
    const calls: string[] = [];
    mockCallTool = (name) => {
      calls.push(name);
      if (name === 'get_window_state')
        return { structuredContent: { pid: 7, window_id: 8, window_title: title } };
      if (name === 'list_windows')
        return {
          structuredContent: {
            windows: [
              { pid: 7, window_id: 9, title: 'Order Form' },
              { pid: 7, window_id: 8, title },
            ],
          },
        };
      return { content: [] };
    };
    const execute = (name: string, args: Record<string, unknown>) =>
      tools.get(`computer_use_${name}`)!.execute('id', args, undefined, undefined, mockCtx);
    const target = { pid: 7, window_id: 8 };
    const press = (args = {}) =>
      execute('press_key', { ...target, key: 'Return', delivery_mode: 'foreground', ...args });
    expect(await press()).toMatchObject({ isError: true });
    await execute('get_window_state', target);
    expect(await press({ window_id: 9 })).toMatchObject({ isError: true });
    expect(await press({ session: 'other' })).toMatchObject({ isError: true });
    expect(mockCtx.ui.confirm).not.toHaveBeenCalled();
    await press();
    expect(calls.filter((n) => n === 'press_key')).toHaveLength(1);
    await execute('get_window_state', target);
    mockCtx.ui.confirm.mockImplementationOnce(async () => {
      title = 'Different tab';
      return true;
    });
    expect(await press()).toMatchObject({ isError: true });
    expect(calls.filter((n) => n === 'press_key')).toHaveLength(1);
    expect(mockCtx.ui.confirm).toHaveBeenCalledTimes(2);
    expect(mockCtx.ui.confirm.mock.calls[0]?.[1]).toContain('Order Form');
  });

  it('pins unattended form input to the operator-selected process and unique live window', async () => {
    mockPi.getFlag.mockReturnValue('7:Order Form');
    await start({ toolProfile: 'full', confirmDangerousActions: false });
    const windows = [
      { pid: 7, window_id: 8, title: 'Order Form' },
      { pid: 7, window_id: 9, title: 'Other' },
    ];
    let denied = true;
    const writes: unknown[] = [];
    mockCallTool = (name, args) => {
      if (name === 'list_windows') return { structuredContent: { windows } };
      if (name === 'get_window_state' && denied)
        return { isError: true, content: [{ type: 'text', text: 'ax_not_granted' }] };
      if (name === 'get_window_state')
        return { structuredContent: { ...args, window_title: 'Order Form', snapshot_id: 's1' } };
      if (name !== 'check_permissions') writes.push(args);
      return { content: [] };
    };
    const execute = (name: string, args: Record<string, unknown>) =>
      tools
        .get(`computer_use_${name}`)!
        .execute('id', args, undefined, undefined, { ...mockCtx, hasUI: false });
    const target = { pid: 7, window_id: 8 };
    expect(await execute('click', target)).toMatchObject({ isError: true });
    expect(JSON.stringify(await execute('get_window_state', target))).toContain('ax_not_granted');
    denied = false;
    await execute('get_window_state', target);
    expect(await execute('click', { pid: 7, window_id: 9 })).toMatchObject({ isError: true });
    expect(
      await execute('type_text', { ...target, target: { kind: 'window', pid: 7, window_id: 9 } }),
    ).toMatchObject({ isError: true });
    expect(await execute('get_window_state', { pid: 9, window_id: 8 })).toMatchObject({
      isError: true,
    });
    expect(writes).toEqual([]);
    await execute('get_window_state', target);
    await execute('click', { ...target, element_token: 's1:1' });
    expect(writes).toEqual([{ ...target, element_token: 's1:1', delivery_mode: 'background' }]);
    await execute('get_window_state', target);
    windows[1]!.title = 'Order Form';
    expect(await execute('click', { ...target, element_token: 's1:1' })).toMatchObject({
      isError: true,
    });
    windows[0]!.title = 'Other';
    expect(await execute('get_window_state', { pid: 7, window_id: 9 })).toMatchObject({
      isError: true,
    });
    expect(writes).toEqual([{ ...target, element_token: 's1:1', delivery_mode: 'background' }]);
  });

  it('requires script approval when app launch confirmation is enabled', async () => {
    enableAutomation();
    await start({ confirmDangerousActions: false, confirmAppLaunch: true });
    mockCtx.ui.confirm.mockResolvedValueOnce(false);
    const invoked = vi.fn(() => ({ content: [] }));
    mockCallTool = invoked;

    const result = (await tools
      .get('computer_use_run_script')!
      .execute(
        'id',
        { script: 'await cua.launch("Calculator")' },
        undefined,
        undefined,
        mockCtx,
      )) as any;

    expect(invoked).not.toHaveBeenCalled();
    expect(mockCtx.ui.confirm).toHaveBeenCalledOnce();
    expect(result.isError).toBe(true);
  });

  it('does not invoke a high-risk tool when confirmation is declined', async () => {
    let invoked = false;
    mockCtx.ui.confirm.mockResolvedValueOnce(false);
    await start();
    mockCallTool = () => {
      invoked = true;
      return { content: [{ type: 'text', text: 'killed' }] };
    };

    const result = (await tools
      .get('computer_use_kill_app')!
      .execute('id', { pid: 42 }, undefined, undefined, mockCtx)) as any;

    expect(invoked).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('requires interactive user confirmation');
  });

  it.each([
    'clipboard_read',
    'clipboard_write',
    'run_steps',
    'run_script',
  ])('confirms the new %s capability', async (name) => {
    enableAutomation();
    let invoked = false;
    mockCtx.ui.confirm.mockResolvedValueOnce(false);
    await start();
    mockCallTool = () => {
      invoked = true;
      return { content: [{ type: 'text', text: 'clipboard' }] };
    };

    const result = (await tools
      .get(`computer_use_${name}`)!
      .execute('id', {}, undefined, undefined, mockCtx)) as any;

    expect(invoked).toBe(false);
    expect(mockCtx.ui.confirm).toHaveBeenCalledOnce();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('requires interactive user confirmation');
  });

  it.each([
    'permissions_pending: awaiting user grant',
    'ax_not_granted: accessibility denied',
    'HTTP 403: forbidden',
    'unknown driver diagnostic',
  ])('preserves upstream MCP error text alongside hints: %s', async (message) => {
    await start();
    mockCallTool = () => ({
      isError: true,
      content: [
        { type: 'text', text: message },
        { type: 'image', data: 'base64-img', mimeType: 'image/png' },
      ],
      structuredContent: { hint: 'upstream hint', raw: 'driver detail' },
    });
    const result = await tools
      .get('computer_use_check_permissions')!
      .execute('id', { prompt: false }, undefined, undefined, mockCtx);
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          cause: { source: 'Cua Driver', message },
        },
      },
    });
    if (message.startsWith('permissions_pending'))
      expect(JSON.stringify(result)).toContain('permissions_pending');
    if (message.startsWith('ax_')) expect(JSON.stringify(result)).toContain('Accessibility');
  });

  it('uses get_window_state for optional vision analysis', async () => {
    let call: { name: string; args: Record<string, unknown> } | undefined;
    await start({ visionModel: { provider: 'openai', model: 'gpt-4o' } });
    mockCallTool = (name, args) => {
      if (name === 'check_permissions') {
        return {
          content: [{ type: 'text', text: 'Permissions granted.' }],
          structuredContent: { accessibility: true, screen_recording: true },
        };
      }
      call = { name, args };
      return { content: [{ type: 'image', data: 'image-base64', mimeType: 'image/png' }] };
    };

    const tool = tools.get('computer_use_analyze_screenshot')!;
    expect(tool.promptSnippet).toContain('vision model');
    expect(tool.promptGuidelines?.join(' ')).toContain('computer_use_analyze_screenshot');
    expect(tool.promptGuidelines?.join(' ')).toContain('capture_id');
    expect(tool.promptGuidelines?.join(' ')).toContain('screenshot_composited=true');

    const result = (await tool.execute(
      'id',
      { pid: 12, window_id: 34 },
      undefined,
      undefined,
      mockCtx,
    )) as any;

    expect(call).toEqual({
      name: 'get_window_state',
      args: {
        pid: 12,
        window_id: 34,
        include_screenshot: true,
        include_accessibility_tree: false,
      },
    });
    expect(result.content[0].text).toBe('[Vision analysis]\n> vision analysis');
  });

  it('preserves source capture ID, dimensions, and composited warning in analyze_screenshot', async () => {
    await start({ visionModel: { provider: 'openai', model: 'gpt-4o' } });
    mockCallTool = (name) => {
      if (name === 'check_permissions') {
        return {
          structuredContent: { accessibility: true, screen_recording: true },
        };
      }
      return {
        content: [{ type: 'image', data: 'image-base64', mimeType: 'image/png' }],
        structuredContent: {
          capture_id: 'cap-77',
          screenshot_width: 1440,
          screenshot_height: 900,
          screenshot_scale: 2,
          screenshot_composited: true,
        },
      };
    };

    const tool = tools.get('computer_use_analyze_screenshot')!;
    expect(tool.promptSnippet).toContain('vision model');
    expect(tool.promptGuidelines?.join(' ')).toContain('computer_use_analyze_screenshot');
    expect(tool.promptGuidelines?.join(' ')).toContain('capture_id');
    expect(tool.promptGuidelines?.join(' ')).toContain('screenshot_composited=true');

    const result = (await tool.execute(
      'id',
      { pid: 12, window_id: 34 },
      undefined,
      undefined,
      mockCtx,
    )) as any;

    const text = result.content.map((c: { text?: string }) => c.text ?? '').join('\n');
    expect(text).toContain('vision analysis');
    expect(text).toContain('capture_id=cap-77');
    expect(text).toContain('screenshot_dimensions=1440x900 (scale=2x)');
    expect(text).toContain('screenshot_composited=true');
    expect(result.details).toEqual({
      capture_id: 'cap-77',
      screenshot_width: 1440,
      screenshot_height: 900,
      screenshot_scale: 2,
      screenshot_composited: true,
    });
  });

  it('isolates daemon state and first connection across sessions', async () => {
    let connects = 0;
    mockConnect = async () => {
      connects++;
    };

    await start();
    const firstTools = new Map(tools);
    const firstShutdownHandlers = [...(handlers.session_shutdown ?? [])];
    await start();

    await Promise.all([
      firstTools.get('computer_use_list_apps')!.execute('first', {}, undefined, undefined, mockCtx),
      tools.get('computer_use_list_apps')!.execute('second', {}, undefined, undefined, mockCtx),
    ]);

    expect(connects).toBe(2);
    for (const handler of firstShutdownHandlers) await handler({}, mockCtx);
    expect(closeCount).toBe(1);
    for (const handler of handlers.session_shutdown ?? []) await handler({}, mockCtx);
    expect(closeCount).toBe(2);
  });

  it('closes the MCP client on session shutdown after it was used', async () => {
    await start();
    await tools.get('computer_use_list_apps')!.execute('id', {}, undefined, undefined, mockCtx);
    for (const handler of handlers.session_shutdown ?? []) await handler({}, mockCtx);
    expect(closeCount).toBeGreaterThan(0);
  });

  describe('deferred tool groups', () => {
    it('hides manual discovery only while native tool_search is active', async () => {
      await start();
      const prepare = tools.get('computer_use_tools')!.prepareLoadout!;
      expect(prepare({ declared: [] })).toBeUndefined();
      expect(prepare({ declared: [{ name: 'tool_search' }] })).toEqual({
        hiddenDeclarations: ['computer_use_tools'],
      });
      expect(prepare({ declared: [] })).toBeUndefined();
    });

    it('exposes optional desktop tools through native discovery', async () => {
      await start();
      expect(tools.get('computer_use_browser_navigate')).toMatchObject({
        exposure: 'deferred',
        namespace: { name: 'computer_use' },
      });
      expect(tools.get('computer_use_click')).toMatchObject({
        exposure: 'direct',
        namespace: { name: 'computer_use' },
      });
    });
    it('defers every driver tool with the lazy profile on native Pi', async () => {
      await start({ toolProfile: 'lazy' });

      for (const tool of bundledTools) {
        const name = `computer_use_${tool.name}`;
        expect(tools.get(name)).toMatchObject({
          exposure: 'deferred',
          namespace: { name: 'computer_use' },
        });
        expect(mockPi.getActiveTools()).not.toContain(name);
      }
      expect(mockPi.getActiveTools()).toEqual(expect.arrayContaining(['read', 'bash']));
    });

    it('falls back to core with the lazy profile on legacy Pi', async () => {
      piVersion.value = '0.85.1';
      await start({ toolProfile: 'lazy' });

      expect(tools.get('computer_use_click')).not.toHaveProperty('exposure');
      expect(tools.get('computer_use_browser_navigate')).not.toHaveProperty('exposure');
      expect(mockPi.getActiveTools()).toEqual(
        expect.arrayContaining(['computer_use_click', 'computer_use_list_apps', 'read', 'bash']),
      );
      expect(mockPi.getActiveTools()).not.toContain('computer_use_browser_navigate');
      await tools
        .get('computer_use_tools')!
        .execute('id', { group: 'browser' }, undefined, undefined, mockCtx);
      expect(mockPi.getActiveTools()).toContain('computer_use_browser_navigate');
    });

    it('keeps manual activation on legacy Pi', async () => {
      piVersion.value = '0.85.1';
      await start();
      expect(tools.get('computer_use_browser_navigate')).not.toHaveProperty('exposure');
      await tools
        .get('computer_use_tools')!
        .execute('id', { group: 'browser' }, undefined, undefined, mockCtx);
      expect(mockPi.getActiveTools()).toContain('computer_use_browser_navigate');
    });

    it('activates only the core profile by default', async () => {
      await start();

      const active = mockPi.getActiveTools();
      expect(
        bundledTools.filter((tool) => active.includes(`computer_use_${tool.name}`)),
      ).toHaveLength(14);
      for (const tool of bundledTools) {
        if (active.includes(`computer_use_${tool.name}`)) {
          expect(tools.get(`computer_use_${tool.name}`)?.exposure).toBe('direct');
        }
      }
      expect(active).toContain('computer_use_click');
      expect(active).toContain('computer_use_list_apps');
      expect(active).toContain('computer_use_verify_state');
      expect(active).toContain('computer_use_tools');
      expect(active).not.toContain('computer_use_browser_click');
      expect(active).not.toContain('computer_use_start_recording');
      expect(active).not.toContain('computer_use_kill_app');
      expect(active).toContain('read');
      expect(active).toContain('bash');
    });

    it('keeps every driver tool active with toolProfile full', async () => {
      await start({ toolProfile: 'full' });

      const active = mockPi.getActiveTools();
      for (const tool of bundledTools) {
        expect(active).toContain(`computer_use_${tool.name}`);
        expect(tools.get(`computer_use_${tool.name}`)?.exposure).toBe('direct');
      }
      expect(active).toContain('computer_use_browser_click');
      expect(active).toContain('computer_use_start_recording');
      expect(active).toContain('computer_use_kill_app');
    });

    it('lists groups and status without activating when no group is given', async () => {
      await start();

      const result = (await tools
        .get('computer_use_tools')!
        .execute('id', {}, undefined, undefined, mockCtx)) as any;

      expect(result.isError).not.toBe(true);
      expect(result.content[0].text).toContain('browser');
      expect(result.content[0].text).toContain('recording');
      expect(mockPi.getActiveTools()).not.toContain('computer_use_browser_click');
    });

    it('activates a group for the following turns', async () => {
      await start();

      const result = (await tools
        .get('computer_use_tools')!
        .execute('id', { group: 'browser' }, undefined, undefined, mockCtx)) as any;

      expect(result.isError).not.toBe(true);
      expect(result.content[0].text).toContain('computer_use_browser_click');
      const active = mockPi.getActiveTools();
      expect(active).toContain('computer_use_browser_click');
      expect(active).toContain('computer_use_browser_navigate');
      expect(active).toContain('computer_use_browser_select');
      expect(active).not.toContain('computer_use_start_recording');
    });

    it('activates batch tools through the automation group', async () => {
      await start();
      expect(mockPi.getActiveTools()).not.toContain('computer_use_run_script');
      await commands.get('computer-use-tools')!.handler('automation', mockCtx);
      expect(mockPi.getActiveTools()).toContain('computer_use_run_script');
      expect(mockPi.getActiveTools()).toContain('computer_use_run_steps');
    });

    it('activates optional extensions and visual parsing through diagnostics', async () => {
      await start();
      expect(mockPi.getActiveTools()).not.toContain('computer_use_get_guide');
      expect(mockPi.getActiveTools()).not.toContain('computer_use_parse_visual_regions');
      expect(mockPi.getActiveTools()).not.toContain('computer_use_install_extension');

      await commands.get('computer-use-tools')!.handler('diagnostics', mockCtx);

      expect(mockPi.getActiveTools()).toContain('computer_use_get_guide');
      expect(mockPi.getActiveTools()).toContain('computer_use_parse_visual_regions');
      expect(mockPi.getActiveTools()).toContain('computer_use_install_extension');
    });

    it('reports group activation as idempotent', async () => {
      await start();
      const meta = tools.get('computer_use_tools')!;
      await meta.execute('first', { group: 'browser' }, undefined, undefined, mockCtx);

      const result = (await meta.execute(
        'second',
        { group: 'browser' },
        undefined,
        undefined,
        mockCtx,
      )) as any;

      expect(result.content[0].text).toContain('Already active');
    });

    it('activates a group via the slash command', async () => {
      await start();

      await commands.get('computer-use-tools')!.handler('recording', mockCtx);

      expect(mockPi.getActiveTools()).toContain('computer_use_start_recording');
      expect(notify).toHaveBeenCalledWith(expect.stringContaining('recording'), 'info');
    });

    it('warns on an unknown group in the slash command', async () => {
      await start();

      await commands.get('computer-use-tools')!.handler('nope', mockCtx);

      expect(notify).toHaveBeenCalledWith(expect.stringContaining('unknown group'), 'warning');
      expect(mockPi.getActiveTools()).not.toContain('computer_use_nope');
    });

    it('points to computer_use_connect when the driver is unavailable', async () => {
      mockConnect = async () => {
        throw new Error('connection refused');
      };
      await start({ mode: 'path', binaryPath: '/mock/cua-driver' }, 'linux');

      const result = (await tools
        .get('computer_use_tools')!
        .execute('id', { group: 'browser' }, undefined, undefined, mockCtx)) as any;

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('computer_use_connect');
      expect(mockPi.getActiveTools()).not.toContain('computer_use_browser_click');
    });

    it('errors when a group has no tools registered on this platform', async () => {
      mockLiveTools = [
        { name: 'click', description: 'Click', inputSchema: { type: 'object', properties: {} } },
        {
          name: 'type_text',
          description: 'Type',
          inputSchema: { type: 'object', properties: {} },
        },
      ];
      await start({ mode: 'path', binaryPath: '/mock/cua-driver' }, 'linux');

      const result = (await tools
        .get('computer_use_tools')!
        .execute('id', { group: 'browser' }, undefined, undefined, mockCtx)) as any;

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('no tools registered on this platform');
    });

    it('narrows the profile again after recovery via the slash command', async () => {
      let attempts = 0;
      mockConnect = async () => {
        attempts++;
        if (attempts === 1) throw new Error('connection refused');
      };
      await start({ mode: 'path', binaryPath: '/mock/cua-driver' }, 'linux');

      await commands.get('computer-use-connect')!.handler('', mockCtx);

      const active = mockPi.getActiveTools();
      expect(active).toContain('computer_use_click');
      expect(active).not.toContain('computer_use_browser_click');
    });

    it('narrows the profile again after a recovery reconnect', async () => {
      let attempts = 0;
      mockConnect = async () => {
        attempts++;
        if (attempts === 1) throw new Error('connection refused');
      };
      await start({ mode: 'path', binaryPath: '/mock/cua-driver' }, 'linux');
      expect(mockPi.getActiveTools()).not.toContain('computer_use_click');

      await tools.get('computer_use_connect')!.execute('retry', {}, undefined, undefined, mockCtx);

      const active = mockPi.getActiveTools();
      expect(active).toContain('computer_use_click');
      expect(active).not.toContain('computer_use_browser_click');
    });
  });

  it('does not cache launch_app approval when the call is cancelled before the prompt resolves', async () => {
    await start({ confirmAppLaunch: true });
    let resolveConfirm!: (value: boolean) => void;
    let markPromptShown!: () => void;
    const promptShown = new Promise<void>((resolve) => {
      markPromptShown = resolve;
    });
    mockCtx.ui.confirm = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve;
          markPromptShown();
        }),
    );

    const ac = new AbortController();
    const pendingLaunch = tools
      .get('computer_use_launch_app')!
      .execute('c1', { name: 'Notes' }, ac.signal, undefined, mockCtx);
    await promptShown;
    ac.abort(new Error('user cancelled'));
    await expect(pendingLaunch).rejects.toThrow();

    // A late Yes must not populate approvedLaunchApprovalKeys.
    resolveConfirm(true);
    await Promise.resolve();

    mockCtx.ui.confirm = vi.fn().mockResolvedValue(false);
    const second = (await tools
      .get('computer_use_launch_app')!
      .execute('c2', { name: 'Notes' }, undefined, undefined, mockCtx)) as { isError?: boolean };
    expect(second.isError).toBe(true);
    expect(mockCtx.ui.confirm).toHaveBeenCalledTimes(1);
  });

  it('re-reads authorization settings on confirmable tools and denies on malformed settings', async () => {
    await start({ confirmDangerousActions: false });
    const driverCalls: string[] = [];
    mockCallTool = async (name) => {
      driverCalls.push(name);
      return { content: [{ type: 'text', text: 'ok' }] };
    };

    // Enable confirmation mid-session without restarting Pi.
    mockConfigContent = JSON.stringify({
      'pi-computer-use': { confirmDangerousActions: true },
    });
    mockCtx.ui.confirm = vi.fn().mockResolvedValue(false);
    const blocked = (await tools
      .get('computer_use_kill_app')!
      .execute('c1', { pid: 123 }, undefined, undefined, mockCtx)) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(blocked.isError).toBe(true);
    expect(mockCtx.ui.confirm).toHaveBeenCalledTimes(1);

    // Malformed settings deny authorization instead of falling back to defaults.
    mockConfigContent = '{ invalid json';
    const malformed = (await tools
      .get('computer_use_kill_app')!
      .execute('c2', { pid: 123 }, undefined, undefined, mockCtx)) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(malformed.isError).toBe(true);
    expect(malformed.content[0]!.text).toContain('configuration_error');
    expect(driverCalls).toEqual([]);
  });

  it('rejects a stale kill_app confirmation across session replacement and forwards AbortSignal to ctx.ui.confirm', async () => {
    await start({ confirmDangerousActions: true });
    const driverCalls: string[] = [];
    mockCallTool = async (name) => {
      driverCalls.push(name);
      return { content: [{ type: 'text', text: 'ok' }] };
    };

    let resolveConfirm!: (value: boolean) => void;
    let markPromptShown!: () => void;
    let capturedOpts: { signal?: AbortSignal } | undefined;
    const promptShown = new Promise<void>((resolve) => {
      markPromptShown = resolve;
    });
    mockCtx.ui.confirm = vi.fn(
      (_title: string, _msg: string, opts?: { signal?: AbortSignal }) =>
        new Promise<boolean>((resolve) => {
          capturedOpts = opts;
          resolveConfirm = resolve;
          markPromptShown();
        }),
    );

    const caller = new AbortController();
    const pendingKill = tools
      .get('computer_use_kill_app')!
      .execute('c1', { pid: 123 }, caller.signal, undefined, mockCtx) as Promise<{
      isError?: boolean;
    }>;
    await promptShown;
    expect(capturedOpts?.signal).toBeInstanceOf(AbortSignal);
    expect(capturedOpts?.signal?.aborted).toBe(false);

    // Replace the session while the confirmation dialog is still open and caller signal is live.
    for (const handler of handlers.session_shutdown ?? []) await handler({}, mockCtx);
    expect(capturedOpts?.signal?.aborted).toBe(true);
    for (const handler of handlers.session_start ?? []) await handler({}, mockCtx);

    resolveConfirm(true);
    const result = await pendingKill;
    expect(result.isError).toBe(true);
    expect(driverCalls).toEqual([]);

    // Core observation and input tools share the identical shared-desktop guideline so lazy single-tool selection sees it and Pi deduplicates it across core/full sets.
    const getWindowStateGuidelines = tools.get('computer_use_get_window_state')?.promptGuidelines;
    const clickGuidelines = tools.get('computer_use_click')?.promptGuidelines;
    const description = tools.get('computer_use_get_window_state')?.description;
    expect(description).toContain('include_screenshot=false');
    expect(description).toContain('since="latest"');
    expect(getWindowStateGuidelines).toHaveLength(1);
    expect(clickGuidelines).toEqual(getWindowStateGuidelines);
    expect(clickGuidelines?.[0]).toContain('Prefer background actions');
  });
});

describe('config', () => {
  it('defaults to the bundled driver', async () => {
    const { resolveConfig } = await import('../config.js');
    expect(resolveConfig().mode).toBe('bundled');
  });

  it('defaults to the core tool profile', async () => {
    const { resolveConfig } = await import('../config.js');
    expect(resolveConfig().toolProfile).toBe('core');
  });

  it.each(['full', 'lazy'] as const)('preserves the %s tool profile', async (toolProfile) => {
    const { resolveConfig } = await import('../config.js');
    expect(resolveConfig({ toolProfile }).toolProfile).toBe(toolProfile);
  });

  it('preserves a custom path and vision model', async () => {
    const { resolveConfig } = await import('../config.js');
    expect(
      resolveConfig({
        mode: 'path',
        binaryPath: '/opt/cua-driver',
        visionModel: { provider: 'openai', model: 'gpt-4o' },
      }),
    ).toMatchObject({
      mode: 'path',
      binaryPath: '/opt/cua-driver',
      visionModel: { provider: 'openai', model: 'gpt-4o' },
    });
  });
});
