import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, sep } from 'node:path';
import { getPackageDir } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';

const mockSpawn = vi.fn();
const mockRm = vi.fn<typeof remove>();
const { rm: remove } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const trustedRuntime = realpathSync.native(process.execPath);
const trustedCli = realpathSync.native(join(getPackageDir(), 'dist', 'cli.js'));
const piExecutableName = process.platform === 'win32' ? 'pi.exe' : 'pi';
const temporaryDirectories = new Set<string>();

vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  rm: (...args: Parameters<typeof remove>) => mockRm(...args),
}));

const { ChatBridge, resolvePiCommand } = await import('../cli.js');

function createChild(stdoutText: string, exitCode = 0) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  setTimeout(() => {
    child.stdout.emit('data', Buffer.from(stdoutText));
    child.emit('close', exitCode);
  }, 0);
  return child;
}

function createPendingChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => {
    setTimeout(() => child.emit('close', null), 0);
  });
  return child;
}

function createTemporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.add(directory);
  return directory;
}

function writeExecutable(path: string): void {
  writeFileSync(path, '');
  chmodSync(path, 0o755);
}

function createTemporaryImage(): { directory: string; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'pi-channels-feishu-image-'));
  const path = join(directory, 'image');
  writeFileSync(path, 'fake-png');
  temporaryDirectories.add(directory);
  return { directory, path };
}

function sessionFileArg(call: unknown[] | undefined): string {
  const args = call?.[1] as string[] | undefined;
  const index = args?.indexOf('--session') ?? -1;
  return index >= 0 ? (args?.[index + 1] ?? '') : '';
}

function mockRegistrationLookup() {
  return vi.fn().mockReturnValue({ adapter: { sendTyping: vi.fn(async () => {}) } });
}

describe('ChatBridge', () => {
  beforeEach(() => {
    mockSpawn.mockReset();
    mockRm.mockReset().mockImplementation(remove);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const key of [
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_MODEL',
      'MODEL',
      'DESKTOP_PORT',
      'PI_AGENT_WORKSPACE',
    ]) {
      vi.stubEnv(key, '');
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const directory of temporaryDirectories) {
      rmSync(directory, { recursive: true, force: true });
    }
    temporaryDirectories.clear();
  });

  test('runs pi prompt and sends reply with original metadata', async () => {
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'ping',
      metadata: { messageId: 'om_1', threadId: 'omt_1' },
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      trustedRuntime,
      [
        trustedCli,
        '-p',
        '--offline',
        '--no-extensions',
        '--session',
        expect.stringMatching(/^\/workspace\/\.pi\/channel-sessions\/feishu-[0-9a-f]{24}\.jsonl$/),
        '来自即时通讯的用户消息：\nping',
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
    await vi.waitFor(() => {
      expect(registry.sendReply.mock.lastCall?.at(0)).toEqual({
        adapter: 'feishu',
        recipient: 'oc_chat',
        text: 'pong',
        metadata: { messageId: 'om_1', threadId: 'omt_1' },
      });
    });
  });

  it('passes image attachments to the Pi CLI as @file arguments', async () => {
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: '请看图',
      attachments: [{ type: 'image', path: '/tmp/feishu-image.png', mimeType: 'image/png' }],
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      trustedRuntime,
      [
        trustedCli,
        '-p',
        '--offline',
        '--no-extensions',
        '--session',
        expect.stringMatching(/^\/workspace\/\.pi\/channel-sessions\/feishu-[0-9a-f]{24}\.jsonl$/),
        '@/tmp/feishu-image.png',
        '来自即时通讯的用户消息：\n请看图',
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
  });

  it('loads only the whitelisted extensions in the bridge child session', async () => {
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      {
        enabled: true,
        // Blank, flag-like and duplicate entries must not reach the child argv.
        extensions: [
          ' npm:@example/pi-thing ',
          '',
          '--no-skills',
          'npm:@example/pi-thing',
          './local-extension.ts',
        ],
      },
      '/workspace',
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'ping',
      metadata: { messageId: 'om_1', threadId: 'omt_1' },
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      trustedRuntime,
      [
        trustedCli,
        '-p',
        '--offline',
        '--no-extensions',
        '--session',
        expect.stringMatching(/^\/workspace\/\.pi\/channel-sessions\/feishu-[0-9a-f]{24}\.jsonl$/),
        '-e',
        'npm:@example/pi-thing',
        '-e',
        './local-extension.ts',
        '来自即时通讯的用户消息：\nping',
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
  });

  it('loads installed npm: and git: sources instead of letting the offline child skip them', async () => {
    const configDir = createTemporaryDirectory('pi-channels-config-');
    mkdirSync(join(configDir, 'npm', 'node_modules', '@example', 'pi-thing'), { recursive: true });
    mkdirSync(join(configDir, 'git', 'github.com', 'example', 'pi-git'), { recursive: true });
    vi.stubEnv('PI_CODING_AGENT_DIR', configDir);
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      {
        enabled: true,
        extensions: [
          'npm:@example/pi-thing@1.2.3',
          'git:github.com/example/pi-git#main',
          'npm:@example/pi-missing',
          'git:github.com/example/pi-missing',
        ],
      },
      '/workspace',
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'ping',
      metadata: { messageId: 'om_1', threadId: 'omt_1' },
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      trustedRuntime,
      [
        trustedCli,
        '-p',
        '--offline',
        '--no-extensions',
        '--session',
        expect.stringMatching(/^\/workspace\/\.pi\/channel-sessions\/feishu-[0-9a-f]{24}\.jsonl$/),
        '-e',
        join(configDir, 'npm', 'node_modules', '@example', 'pi-thing'),
        '-e',
        join(configDir, 'git', 'github.com', 'example', 'pi-git'),
        '-e',
        'npm:@example/pi-missing',
        '-e',
        'git:github.com/example/pi-missing',
        '来自即时通讯的用户消息：\nping',
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
  });

  it('cleans Feishu temporary image attachments after the prompt finishes', async () => {
    const { directory: attachmentDir, path: imagePath } = createTemporaryImage();
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: '请看图',
      attachments: [{ type: 'image', path: imagePath, mimeType: 'image/png' }],
    });

    await vi.waitFor(() =>
      expect(registry.sendReply.mock.lastCall?.at(0)).toMatchObject({ text: 'pong' }),
    );
    expect(existsSync(attachmentDir)).toBe(false);
  });

  it('forwards an image attachment when the message text is empty', async () => {
    const { directory: attachmentDir, path: imagePath } = createTemporaryImage();
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: '',
      attachments: [{ type: 'image', path: imagePath, mimeType: 'image/png' }],
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      trustedRuntime,
      [
        trustedCli,
        '-p',
        '--offline',
        '--no-extensions',
        '--session',
        expect.stringMatching(/^\/workspace\/\.pi\/channel-sessions\/feishu-[0-9a-f]{24}\.jsonl$/),
        `@${imagePath}`,
        '来自即时通讯的用户消息：\n',
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
    await vi.waitFor(() =>
      expect(registry.sendReply.mock.lastCall?.at(0)).toMatchObject({ text: 'pong' }),
    );
    expect(existsSync(attachmentDir)).toBe(false);
  });

  it('cleans a rejected image attachment when the sender queue is full', async () => {
    const pendingChild = createPendingChild();
    mockSpawn.mockReturnValue(pendingChild);
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      { enabled: true, maxConcurrent: 1, maxQueuePerSender: 1 },
      '/workspace',
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'first' });
    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'queued' });
    const { directory, path } = createTemporaryImage();
    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'rejected',
      attachments: [{ type: 'image', path }],
    });

    expect(registry.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Queue full (1 pending). Wait or send /abort.' }),
    );
    expect(existsSync(directory)).toBe(false);
    bridge.stop();
  });

  it.each(['replace', 'stop', 'reset'])('does not start discarded turns on %s', async (action) => {
    const child = createPendingChild();
    mockSpawn.mockReturnValue(child);
    const phases: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { userMessage, phase } = JSON.parse(String(init.body));
      phases.push(`${userMessage}:${phase}`);
      return new Response('{}');
    });
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(async () => ({ ok: true })),
    };
    const bridge = new ChatBridge({ apiBase: 'http://localhost' }, '/workspace', registry as never);
    bridge.start();
    const chat = { adapter: 'wecom', sender: 'chat' };
    await bridge.handleMessage({ ...chat, text: 'first' });
    const { directory, path } = createTemporaryImage();
    await bridge.handleMessage({
      ...chat,
      text: 'queued',
      metadata: { wecomReplyFrame: { headers: { req_id: 'queued' } } },
      attachments: [{ type: 'image', path }],
    });
    expect(bridge.stats().queued).toBe(1);
    expect(registry.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: '收到，正在处理...' }),
      expect.any(AbortSignal),
    );
    if (action === 'replace') {
      registry.getRegistration.mockReturnValue({ adapter: {} });
      child.emit('close', 0);
    } else if (action === 'reset') {
      await bridge.handleMessage({ ...chat, text: '/new' });
    } else {
      bridge.stop();
    }
    await vi.waitFor(() => {
      expect(existsSync(directory)).toBe(false);
      expect(phases).toContain('first:completed');
    });
    expect(phases).toEqual(['first:started', 'first:completed']);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(registry.sendReply).toHaveBeenCalledTimes(action === 'reset' ? 2 : 1);
  });

  it('cleans queued image attachments when the bridge stops', async () => {
    const pendingChild = createPendingChild();
    mockSpawn.mockReturnValue(pendingChild);
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      { enabled: true, maxConcurrent: 1 },
      '/workspace',
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'first' });
    const { directory, path } = createTemporaryImage();
    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'queued',
      attachments: [{ type: 'image', path }],
    });

    bridge.stop();

    await vi.waitFor(() => expect(existsSync(directory)).toBe(false));
  });

  it('does not execute a project-local Pi binary discovered from cwd', async () => {
    const cwd = join(tmpdir(), `pi-channels-bridge-${process.pid}`);
    rmSync(cwd, { recursive: true, force: true });
    try {
      const localBin = join(cwd, 'node_modules', '.bin', 'pi');
      mkdirSync(join(cwd, 'node_modules', '.bin'), { recursive: true });
      writeFileSync(localBin, '#!/bin/sh\n');
      mockSpawn.mockReturnValue(createChild('pong'));
      const registry = {
        getRegistration: mockRegistrationLookup(),
        sendReply: vi.fn(() => Promise.resolve({ ok: true })),
      };
      const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
      bridge.start();

      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'ping' });
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());

      expect(mockSpawn.mock.calls[0]?.[0]).toBe(trustedRuntime);
      expect(mockSpawn.mock.calls[0]?.[1]?.[0]).toBe(trustedCli);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('uses pi from PATH when the package CLI is missing', () => {
    const packageDir = createTemporaryDirectory('pi-channels-package-without-cli-');
    const binDir = createTemporaryDirectory('pi-channels-path-bin-');
    const cwd = createTemporaryDirectory('pi-channels-workspace-');
    const binary = join(binDir, piExecutableName);
    writeExecutable(binary);
    vi.stubEnv('PATH', binDir);

    expect(resolvePiCommand('', cwd, packageDir)).toEqual({
      command: realpathSync.native(binary),
      argsPrefix: [],
    });
  });

  it('skips non-executable PATH candidates', () => {
    const packageDir = createTemporaryDirectory('pi-channels-package-without-cli-');
    const directoryBinDir = createTemporaryDirectory('pi-channels-directory-bin-');
    const executableBinDir = createTemporaryDirectory('pi-channels-executable-path-bin-');
    const cwd = createTemporaryDirectory('pi-channels-workspace-');
    mkdirSync(join(directoryBinDir, piExecutableName));
    const executableBinary = join(executableBinDir, piExecutableName);
    writeExecutable(executableBinary);
    const pathEntries = [directoryBinDir];
    if (process.platform !== 'win32') {
      const nonExecutableBinDir = createTemporaryDirectory('pi-channels-non-executable-bin-');
      const nonExecutableBinary = join(nonExecutableBinDir, piExecutableName);
      writeFileSync(nonExecutableBinary, '');
      chmodSync(nonExecutableBinary, 0o644);
      pathEntries.push(nonExecutableBinDir);
    }
    pathEntries.push(executableBinDir);
    vi.stubEnv('PATH', pathEntries.join(delimiter));

    expect(resolvePiCommand('', cwd, packageDir)).toEqual({
      command: realpathSync.native(executableBinary),
      argsPrefix: [],
    });
  });

  it('skips workspace-local Pi binaries when resolving PATH', () => {
    const cwd = createTemporaryDirectory('pi-channels-path-workspace-');
    const localBinDir = join(cwd, 'node_modules', '.bin');
    mkdirSync(localBinDir, { recursive: true });
    const externalBinDir = createTemporaryDirectory('pi-channels-external-path-bin-');
    const localBinary = join(localBinDir, piExecutableName);
    const externalBinary = join(externalBinDir, piExecutableName);
    writeExecutable(localBinary);
    writeExecutable(externalBinary);
    vi.stubEnv('PATH', [localBinDir, externalBinDir].join(delimiter));

    expect(
      resolvePiCommand('', cwd, createTemporaryDirectory('pi-channels-package-without-cli-')),
    ).toEqual({
      command: realpathSync.native(externalBinary),
      argsPrefix: [],
    });
  });

  it('resolves an explicitly configured Pi executable name from PATH', () => {
    const binDir = createTemporaryDirectory('pi-channels-configured-path-bin-');
    const cwd = createTemporaryDirectory('pi-channels-configured-workspace-');
    const binary = join(binDir, piExecutableName);
    writeExecutable(binary);
    vi.stubEnv('PATH', binDir);

    expect(resolvePiCommand(piExecutableName, cwd)).toEqual({
      command: realpathSync.native(binary),
      argsPrefix: [],
    });
  });

  it('rejects an explicit Pi binary inside a dot-prefixed workspace directory', async () => {
    const cwd = join(tmpdir(), `pi-channels-bridge-explicit-${process.pid}`);
    rmSync(cwd, { recursive: true, force: true });
    try {
      const localBin = join(cwd, '..trusted', 'pi');
      mkdirSync(join(cwd, '..trusted'), { recursive: true });
      writeFileSync(localBin, '#!/bin/sh\n');
      mockSpawn.mockReturnValue(createChild('pong'));
      const registry = {
        getRegistration: mockRegistrationLookup(),
        sendReply: vi.fn(() => Promise.resolve({ ok: true })),
      };
      const bridge = new ChatBridge({ enabled: true, piBin: localBin }, cwd, registry as never);
      bridge.start();

      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'ping' });
      await vi.waitFor(() => expect(registry.sendReply).toHaveBeenCalled());

      expect(mockSpawn).not.toHaveBeenCalled();
      expect(registry.sendReply.mock.lastCall?.at(0)).toMatchObject({
        text: expect.stringContaining('must be outside the workspace'),
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('registers the bridge provider when anthropic-compatible env is configured', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://credits.amaster.ai');
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    vi.stubEnv('ANTHROPIC_MODEL', 'kimi-k2.5');
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'ping',
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockSpawn).toHaveBeenCalledWith(
      trustedRuntime,
      [
        trustedCli,
        '-p',
        '--offline',
        '--no-extensions',
        '--session',
        expect.stringMatching(/^\/workspace\/\.pi\/channel-sessions\/feishu-[0-9a-f]{24}\.jsonl$/),
        '-e',
        expect.stringContaining('bridge-provider.js'),
        '--provider',
        'anthropic-compatible',
        '--model',
        'kimi-k2.5',
        '来自即时通讯的用户消息：\nping',
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
    await vi.waitFor(() => {
      expect(registry.sendReply.mock.lastCall?.at(0)).toEqual({
        adapter: 'feishu',
        recipient: 'oc_chat',
        text: 'pong',
      });
    });
  });

  test('uses the same pi session file for multiple messages from the same channel session', async () => {
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'dingtalk',
      sender: 'cid_group',
      text: '第一句',
      metadata: { conversationId: 'cid_group' },
    });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));

    await bridge.handleMessage({
      adapter: 'dingtalk',
      sender: 'cid_group',
      text: '第二句',
      metadata: { conversationId: 'cid_group' },
    });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));

    const firstSessionFile = sessionFileArg(mockSpawn.mock.calls[0]);
    const secondSessionFile = sessionFileArg(mockSpawn.mock.calls[1]);
    expect(firstSessionFile).toMatch(
      /^\/workspace\/\.pi\/channel-sessions\/dingtalk-[0-9a-f]{24}\.jsonl$/,
    );
    expect(secondSessionFile).toBe(firstSessionFile);
  });

  test('persists channel turns to the local pi-agent session endpoint when available', async () => {
    vi.stubEnv('DESKTOP_PORT', '18146');
    vi.stubEnv('PI_AGENT_WORKSPACE', '/workspace');
    vi.stubEnv('ANTHROPIC_MODEL', 'kimi-k2.5');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://credits.amaster.ai');
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat:thread_1',
      text: 'ping',
      metadata: { chatId: 'oc_chat', chatName: '项目群' },
    });

    await vi.waitFor(() => {
      const channelCalls = fetchMock.mock.calls.filter(
        (call) => call[0] === 'http://127.0.0.1:18146/internal/channel-sessions/turn',
      );
      expect(channelCalls.length).toBeGreaterThanOrEqual(2);
    });
    const channelCalls = fetchMock.mock.calls.filter(
      (call) => call[0] === 'http://127.0.0.1:18146/internal/channel-sessions/turn',
    );
    for (const call of channelCalls) {
      expect(call[0]).toBe('http://127.0.0.1:18146/internal/channel-sessions/turn');
      expect(call[1]).toEqual(
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'x-pi-agent-internal': 'channel-bridge',
          }),
          body: expect.any(String),
        }),
      );
    }
    const started = JSON.parse(
      String(
        channelCalls.find((call) => String(call[1]?.body).includes('"phase":"started"'))?.[1]?.body,
      ),
    );
    expect(started).toMatchObject({
      phase: 'started',
      sessionId: 'oc_chat',
      conversationId: 'oc_chat',
      title: '飞书 / 项目群',
      adapter: 'feishu',
      recipient: 'oc_chat',
      userMessage: 'ping',
      workspaceDir: '/workspace',
    });
    expect(started).not.toHaveProperty('assistantMessage');
    const body = JSON.parse(
      String(
        channelCalls.find((call) => {
          const raw = String(call[1]?.body);
          return raw.includes('"phase":"completed"') && raw.includes('"assistantMessage":"pong"');
        })?.[1]?.body,
      ),
    );
    expect(body).toMatchObject({
      phase: 'completed',
      sessionId: 'oc_chat',
      conversationId: 'oc_chat',
      title: '飞书 / 项目群',
      adapter: 'feishu',
      recipient: 'oc_chat',
      userMessage: 'ping',
      assistantMessage: 'pong',
      workspaceDir: '/workspace',
      model: {
        provider: 'anthropic-compatible',
        model: 'kimi-k2.5',
      },
    });
  });

  it.each([
    'rejected',
    'replaced',
  ])('preserves CLI completion reporting when delivery is %s', async (mode) => {
    vi.stubEnv('DESKTOP_PORT', '18146');
    vi.stubEnv('PI_AGENT_WORKSPACE', '/workspace');
    const fetchMock = vi.fn(async (_url: unknown, _init: RequestInit) => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(async () => ({ ok: false })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();
    await bridge.handleMessage({ adapter: 'feishu', sender: 'chat', text: 'ping' });
    if (mode === 'replaced') registry.getRegistration.mockReturnValue(undefined);
    await vi.waitFor(() => expect(bridge.stats().activePrompts).toBe(0));
    expect(registry.sendReply).toHaveBeenCalledTimes(mode === 'replaced' ? 0 : 1);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).phase)).toEqual([
      'started',
      'completed',
    ]);
  });

  it('still replies when the session persistence endpoint hangs', async () => {
    vi.stubEnv('DESKTOP_PORT', '18146');
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(5));
    const fetchMock = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'ping' });

    await vi.waitFor(() =>
      expect(registry.sendReply.mock.lastCall?.at(0)).toMatchObject({ text: 'pong' }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:18146/internal/channel-sessions/turn',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it.each([
    '/abort',
    '/new',
  ])('handles %s while the WeCom processing ack is pending', async (text) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sendReply = vi.fn(async (message: { text: string }) => {
      if (message.text === '收到，正在处理...') await pending;
      return { ok: true };
    });
    const registry = { getRegistration: mockRegistrationLookup(), sendReply };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();
    const chat = { adapter: 'wecom', sender: 'chat' };
    const metadata = { wecomReplyFrame: { headers: { req_id: 'original' } } };
    await bridge.handleMessage({ ...chat, text: 'question', metadata });
    expect(sendReply).toHaveBeenCalledTimes(1);
    try {
      void bridge.handleMessage({ ...chat, text });
      await vi.waitFor(() => expect(sendReply).toHaveBeenCalledTimes(2));
    } finally {
      release();
    }
    await vi.waitFor(() => expect(bridge.stats().activePrompts).toBe(0));
    expect(mockSpawn).not.toHaveBeenCalled();
    if (text === '/abort') {
      await vi.waitFor(() =>
        expect(sendReply.mock.calls.at(-1)?.[0]).toMatchObject({ text: '(aborted)', metadata }),
      );
    } else {
      expect(sendReply).toHaveBeenCalledTimes(2);
    }
  });

  test('acks WeCom messages before running the prompt and finishes with the final reply', async () => {
    mockSpawn.mockReturnValue(createChild('done'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'wecom',
      sender: 'wr_group:user_1',
      text: '@amaster 测试',
      metadata: {
        chatId: 'wr_group',
        replyToMessageId: 'msg_x',
        wecomReplyFrame: { headers: { req_id: 'req_x' } },
      },
    });

    expect(registry.sendReply.mock.calls[0]?.at(0)).toEqual({
      adapter: 'wecom',
      recipient: 'wr_group:user_1',
      text: '收到，正在处理...',
      metadata: {
        chatId: 'wr_group',
        replyToMessageId: 'msg_x',
        wecomReplyFrame: { headers: { req_id: 'req_x' } },
        wecomReplyFinish: false,
      },
    });
    expect(registry.sendReply.mock.calls[0]?.at(1)).toBeInstanceOf(AbortSignal);
    await vi.waitFor(() => {
      expect(registry.sendReply.mock.calls[1]?.at(0)).toEqual({
        adapter: 'wecom',
        recipient: 'wr_group:user_1',
        text: 'done',
        metadata: {
          chatId: 'wr_group',
          replyToMessageId: 'msg_x',
          wecomReplyFrame: { headers: { req_id: 'req_x' } },
        },
      });
    });
  });

  test('acks DingTalk messages before running the prompt and finishes with the final reply', async () => {
    mockSpawn.mockReturnValue(createChild('done'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'dingtalk',
      sender: 'cid_group',
      text: '@amaster 测试',
      metadata: {
        conversationId: 'cid_group',
        replyToMessageId: 'msg_ding',
        sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=s1',
        sessionWebhookExpiredTime: Date.now() + 60_000,
      },
    });

    expect(registry.sendReply.mock.calls[0]?.at(0)).toEqual({
      adapter: 'dingtalk',
      recipient: 'cid_group',
      text: '收到，正在处理...',
      metadata: {
        conversationId: 'cid_group',
        replyToMessageId: 'msg_ding',
        sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=s1',
        sessionWebhookExpiredTime: expect.any(Number),
      },
    });
    expect(registry.sendReply.mock.calls[0]?.at(1)).toBeInstanceOf(AbortSignal);
    await vi.waitFor(() => {
      expect(registry.sendReply.mock.calls[1]?.at(0)).toEqual({
        adapter: 'dingtalk',
        recipient: 'cid_group',
        text: 'done',
        metadata: {
          conversationId: 'cid_group',
          replyToMessageId: 'msg_ding',
          sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=s1',
          sessionWebhookExpiredTime: expect.any(Number),
        },
      });
    });
  });

  test('handles built-in /status without spawning pi', async () => {
    const registry = {
      getRegistration: vi.fn(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: '/status',
    });

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(registry.sendReply).toHaveBeenCalledWith({
      adapter: 'feishu',
      recipient: 'oc_chat',
      text: expect.stringContaining('Channel bridge status'),
    });
  });

  it('handles /new before any prompt without creating session storage', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-empty-');
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(existsSync(join(cwd, '.pi'))).toBe(false);
    expect(registry.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Session reset.' }),
    );
  });

  it('deletes the persisted session file when /new resets a session', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-');
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'ping' });
    await vi.waitFor(() =>
      expect(registry.sendReply.mock.lastCall?.at(0)).toMatchObject({ text: 'pong' }),
    );
    const sessionFile = sessionFileArg(mockSpawn.mock.calls[0]);
    const sessionDir = join(cwd, '.pi', 'channel-sessions');
    expect(sessionFile.startsWith(`${sessionDir}${sep}`)).toBe(true);
    writeFileSync(sessionFile, '{"type":"session"}\n');

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

    expect(existsSync(sessionFile)).toBe(false);
    expect(registry.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Session reset.' }),
    );
  });

  it('still delivers the CLI abort result after cancelling the model', async () => {
    mockSpawn.mockReturnValue(createPendingChild());
    const sendReply = vi.fn(async () => ({ ok: true }));
    const bridge = new ChatBridge({}, createTemporaryDirectory('pi-channels-abort-'), {
      getRegistration: mockRegistrationLookup(),
      sendReply,
    } as never);
    bridge.start();
    const message = { adapter: 'feishu', sender: 'chat', text: 'ping' };
    await bridge.handleMessage(message);
    await bridge.handleMessage({ ...message, text: '/abort' });
    await vi.waitFor(() =>
      expect(sendReply).toHaveBeenCalledWith(
        expect.objectContaining({ text: '(aborted)' }),
        expect.objectContaining({ aborted: false }),
        60_000,
      ),
    );
    bridge.stop();
  });

  it('waits for the aborted child to exit before deleting the session file', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-race-');
    const pendingChild = createPendingChild();
    mockSpawn.mockReturnValue(pendingChild);
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'ping' });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
    const sessionFile = sessionFileArg(mockSpawn.mock.calls[0]);
    writeFileSync(sessionFile, '{"type":"session"}\n');

    const reset = bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

    expect(pendingChild.kill).toHaveBeenCalledTimes(1);
    expect(existsSync(sessionFile)).toBe(true);

    await reset;

    expect(existsSync(sessionFile)).toBe(false);
  });

  it('drops queued messages and cleans their attachments when /new resets a session', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-queue-');
    const pendingChild = createPendingChild();
    mockSpawn.mockReturnValue(pendingChild);
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true, maxConcurrent: 1 }, cwd, registry as never);
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'first' });
    const { directory, path } = createTemporaryImage();
    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'queued',
      attachments: [{ type: 'image', path }],
    });

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

    expect(existsSync(directory)).toBe(false);
    expect(registry.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Session reset. Dropped 1 queued message(s).' }),
    );
  });

  it('keeps other channel sessions when /new resets one', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-scope-');
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getRegistration: mockRegistrationLookup(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_one', text: 'ping' });
    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_two', text: 'ping' });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
    const firstFile = sessionFileArg(mockSpawn.mock.calls[0]);
    const secondFile = sessionFileArg(mockSpawn.mock.calls[1]);
    expect(firstFile).not.toBe(secondFile);
    writeFileSync(firstFile, '{"type":"session"}\n');
    writeFileSync(secondFile, '{"type":"session"}\n');

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_one', text: '/new' });

    expect(existsSync(firstFile)).toBe(false);
    expect(existsSync(secondFile)).toBe(true);
  });

  it('resets running and queued Feishu threads that share the chat session file', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-threads-');
    const child = createPendingChild();
    mockSpawn.mockReturnValue(child);
    const registry = {
      getRegistration: vi.fn(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      { enabled: true, persistSessions: false, maxConcurrent: 1 },
      cwd,
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat:thread_one', text: 'first' });
    const sessionFile = sessionFileArg(mockSpawn.mock.calls[0]);
    writeFileSync(sessionFile, 'old history');
    const { directory, path } = createTemporaryImage();
    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat:thread_two',
      text: 'queued',
      attachments: [{ type: 'image', path }],
    });

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(existsSync(sessionFile)).toBe(false);
    expect(existsSync(directory)).toBe(false);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(registry.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Session reset. Dropped 1 queued message(s).' }),
    );
  });

  it('blocks new prompts until all overlapping resets have finished', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-overlap-');
    mockSpawn.mockImplementation(() => createChild('pong'));
    const registry = {
      getRegistration: vi.fn(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      { enabled: true, persistSessions: false },
      cwd,
      registry as never,
    );
    bridge.start();
    const msg = { adapter: 'feishu', sender: 'oc_chat', text: '/new' };
    let finishFirstDeletion = () => {};
    const firstDeletion = new Promise<void>((resolve) => {
      finishFirstDeletion = resolve;
    });
    let finishDeletion = () => {};
    const deletion = new Promise<void>((resolve) => {
      finishDeletion = resolve;
    });
    mockRm
      .mockImplementationOnce(async (...args) => {
        await firstDeletion;
        await remove(...args);
      })
      .mockImplementationOnce(async (...args) => {
        await deletion;
        await remove(...args);
      });
    const first = bridge.handleMessage(msg);
    await vi.waitFor(() => expect(mockRm).toHaveBeenCalledTimes(1));
    await bridge.handleMessage({ ...msg, text: 'discarded by the second reset' });
    const second = bridge.handleMessage(msg);
    await bridge.handleMessage({ ...msg, text: 'new conversation' });
    finishFirstDeletion();
    await first;
    await vi.waitFor(() => expect(mockRm).toHaveBeenCalledTimes(2));

    await bridge.handleMessage({ ...msg, text: 'follow-up' });
    try {
      expect(mockSpawn.mock.calls.length).toBe(0);
    } finally {
      finishDeletion();
      await second;
    }
    await vi.waitFor(() => expect(bridge.stats().activePrompts).toBe(0));
    expect(mockSpawn.mock.calls.length).toBe(2);
    expect(registry.sendReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Session reset. Dropped 1 queued message(s).' }),
    );
  });

  it('does not expose filesystem error messages when /new fails', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-error-');
    const registry = {
      getRegistration: vi.fn(),
      sendReply: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockRm.mockRejectedValueOnce(
      Object.assign(new Error(`EACCES: permission denied, unlink '${cwd}/private-session.jsonl'`), {
        code: 'EACCES',
      }),
    );
    const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
    bridge.start();
    try {
      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

      expect(registry.sendReply).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Session reset failed. Please try again.' }),
      );
      expect(log).toHaveBeenCalledWith('[pi-channels] failed to reset channel session');
    } finally {
      log.mockRestore();
    }
  });
});
