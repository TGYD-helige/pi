import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPersistentFeishuBridgeFromConfig,
  defaultPiCliSessionWorker,
  PersistentFeishuBridge,
  type SessionWorkerPort,
  type SessionWorkerRequest,
} from '../persistent-bridge.js';
import { parseBridgeCliArgs } from '../persistent-bridge-cli.js';
import {
  acquireBridgeLock,
  defaultPersistentStateDir,
  inspectBridgeLock,
  PersistentFeishuStateStore,
  persistentLockFilePath,
  persistentStateFilePath,
} from '../persistent-state.js';
import type {
  ChannelAdapter,
  ChannelMessage,
  IncomingMessage,
  OnIncomingMessage,
} from '../types.js';

function createFakeFeishuAdapter(options?: { failSend?: boolean }) {
  let handler: OnIncomingMessage | null = null;
  const sent: Array<{ message: ChannelMessage; signal?: AbortSignal }> = [];
  let startCount = 0;
  let stopCount = 0;
  let stopped = false;

  const adapter: ChannelAdapter = {
    direction: 'bidirectional',
    async start(onMessage: OnIncomingMessage) {
      startCount += 1;
      stopped = false;
      handler = onMessage;
    },
    async stop() {
      stopCount += 1;
      stopped = true;
      handler = null;
    },
    async send(message: ChannelMessage, signal?: AbortSignal) {
      if (stopped) throw new Error('Adapter already stopped');
      if (options?.failSend) throw new Error('Simulated Feishu send failure');
      sent.push({ message, ...(signal ? { signal } : {}) });
    },
  };

  return {
    adapter,
    sent,
    get startCount() {
      return startCount;
    },
    get stopCount() {
      return stopCount;
    },
    deliver(message: IncomingMessage) {
      if (!handler) throw new Error('Adapter is not listening');
      return handler(message);
    },
  };
}

function feishuMessage(
  overrides: Partial<IncomingMessage> & {
    messageId?: string;
    eventId?: string;
    chatId?: string;
  } = {},
): IncomingMessage {
  const chatId = overrides.chatId ?? 'oc_chat_1';
  const messageId = overrides.messageId ?? 'om_msg_1';
  return {
    adapter: 'feishu',
    sender: overrides.sender ?? chatId,
    text: overrides.text ?? 'Check status',
    ...(overrides.attachments ? { attachments: overrides.attachments } : {}),
    metadata: {
      chatId,
      messageId,
      replyToMessageId: messageId,
      ...(overrides.eventId ? { eventId: overrides.eventId } : {}),
      ...(overrides.metadata ?? {}),
    },
  };
}

describe('PersistentFeishuBridge', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'pi-channels-persistent-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults state directory under Pi home rather than the project working tree', () => {
    const fakeHome = makeTempDir('pi-channels-home-');
    const cwd = makeTempDir('pi-channels-cwd-');
    vi.stubEnv('PI_AGENT_HOME', fakeHome);
    const resolved = defaultPersistentStateDir(cwd);
    expect(resolved.startsWith(fakeHome)).toBe(true);
    expect(resolved.startsWith(cwd)).toBe(false);

    // Untrusted relative stateDir falls back under Pi home; trusted relative resolves under cwd.
    const untrustedRel = defaultPersistentStateDir(cwd, './.pi/channel-bridge', {
      projectTrusted: false,
    });
    expect(untrustedRel.startsWith(fakeHome)).toBe(true);
    const trustedRel = defaultPersistentStateDir(cwd, './custom-state', { projectTrusted: true });
    expect(trustedRel).toBe(join(cwd, 'custom-state'));
  });

  it('routes an inbound Feishu message to the bound session and replies with a bounded signal while CLI is closed', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-state-');
    const boundSessionFile = join(cwd, '.pi', 'sessions', 'my-interactive-session.jsonl');

    const cliStore = new PersistentFeishuStateStore(stateDir);
    await cliStore.setBinding({
      chatId: 'oc_project_alpha',
      sessionId: 'sess-alpha',
      sessionFile: boundSessionFile,
    });

    const feishu = createFakeFeishuAdapter();
    const seenRequests: SessionWorkerRequest[] = [];
    const worker: SessionWorkerPort = {
      async runTurn(request) {
        seenRequests.push(request);
        return { ok: true, response: `Answered in ${request.sessionId}` };
      },
    };

    const bridge = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu.adapter,
      worker,
    });
    await bridge.start();
    try {
      await feishu.deliver(
        feishuMessage({
          chatId: 'oc_project_alpha',
          messageId: 'om_1001',
          eventId: 'ev_1001',
          text: 'What is the current branch?',
        }),
      );
      await bridge.waitForIdle();

      expect(seenRequests).toHaveLength(1);
      expect(seenRequests[0]?.sessionId).toBe('sess-alpha');
      expect(seenRequests[0]?.sessionFile).toBe(boundSessionFile);
      expect(seenRequests[0]?.prompt).toBe('What is the current branch?');

      expect(feishu.sent).toHaveLength(1);
      expect(feishu.sent[0]?.signal).toBeInstanceOf(AbortSignal);
      expect(feishu.sent[0]?.message).toMatchObject({
        adapter: 'feishu',
        recipient: 'oc_project_alpha',
        text: 'Answered in sess-alpha',
        metadata: expect.objectContaining({ messageId: 'om_1001' }),
      });

      const persisted = await cliStore.read();
      expect(persisted.deliveries['feishu:msg:om_1001']?.status).toBe('replied');
      expect(persisted.deliveries['feishu:msg:om_1001']?.sessionFile).toBe(boundSessionFile);
      if (process.platform !== 'win32') {
        const mode = statSync(persistentStateFilePath(stateDir)).mode & 0o777;
        expect(mode).toBe(0o600);
      }
    } finally {
      await bridge.stop();
    }
  });

  it('does not process the same delivered message twice across reconnects or full bridge restarts', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-state-');

    const runTurn = vi.fn(async (request: SessionWorkerRequest) => ({
      ok: true,
      response: `Reply to: ${request.prompt}`,
    }));
    const worker: SessionWorkerPort = { runTurn };

    const feishu1 = createFakeFeishuAdapter();
    const bridge1 = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu1.adapter,
      worker,
    });
    await bridge1.start();

    const firstMsg = feishuMessage({
      chatId: 'oc_dedup',
      messageId: 'om_dup_1',
      eventId: 'ev_dup_1',
      text: 'Deploy release',
    });
    await feishu1.deliver(firstMsg);
    await bridge1.waitForIdle();

    // Redeliver the exact same messageId while running (simulates WS reconnect redelivery).
    await feishu1.deliver(firstMsg);
    await bridge1.waitForIdle();

    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(feishu1.sent).toHaveLength(1);
    expect(bridge1.stats().duplicatesSkipped).toBe(1);

    await bridge1.stop();

    // Start a brand-new bridge instance against the same state directory (simulates restart).
    const feishu2 = createFakeFeishuAdapter();
    const bridge2 = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu2.adapter,
      worker,
    });
    await bridge2.start();
    try {
      await feishu2.deliver(firstMsg);
      await bridge2.waitForIdle();
      expect(runTurn).toHaveBeenCalledTimes(1);
      expect(feishu2.sent).toHaveLength(0);
      expect(bridge2.stats().duplicatesSkipped).toBe(1);

      await feishu2.deliver(
        feishuMessage({
          chatId: 'oc_dedup',
          messageId: 'om_dup_2',
          eventId: 'ev_dup_2',
          text: 'Check logs',
        }),
      );
      await bridge2.waitForIdle();
      expect(runTurn).toHaveBeenCalledTimes(2);
      expect(feishu2.sent).toHaveLength(1);
      expect(feishu2.sent[0]?.message.text).toBe('Reply to: Check logs');
    } finally {
      await bridge2.stop();
    }
  });

  it('marks mid-flight deliveries as interrupted on stop/restart and refuses duplicate replay', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-state-');

    let signalTurnStarted!: () => void;
    const turnStarted = new Promise<void>((resolveStarted) => {
      signalTurnStarted = resolveStarted;
    });

    const worker1: SessionWorkerPort = {
      runTurn: (request) =>
        new Promise((resolveTurn) => {
          signalTurnStarted();
          request.signal.addEventListener(
            'abort',
            () => resolveTurn({ ok: false, response: '', error: 'Aborted' }),
            { once: true },
          );
        }),
    };

    const feishu1 = createFakeFeishuAdapter();
    const bridge1 = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu1.adapter,
      worker: worker1,
    });
    await bridge1.start();

    const inflightMsg = feishuMessage({
      chatId: 'oc_crash',
      messageId: 'om_crash_1',
      text: 'Long side-effecting job',
    });
    await feishu1.deliver(inflightMsg);
    await turnStarted;
    await bridge1.stop();

    // Stopped bridge must not have sent any late reply to a stopped adapter.
    expect(feishu1.sent).toHaveLength(0);

    const runTurn2 = vi.fn(async () => ({ ok: true, response: 'Should not run twice' }));
    const feishu2 = createFakeFeishuAdapter();
    const bridge2 = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu2.adapter,
      worker: { runTurn: runTurn2 },
    });
    await bridge2.start();
    try {
      const stateAfterRestart = await bridge2.stateStore.read();
      expect(stateAfterRestart.deliveries['feishu:msg:om_crash_1']?.status).toBe('interrupted');

      await feishu2.deliver(inflightMsg);
      await bridge2.waitForIdle();
      expect(runTurn2).not.toHaveBeenCalled();
    } finally {
      await bridge2.stop();
    }
  });

  it('serializes turns for different chats bound to the same sessionFile', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-state-');
    const sharedFile = join(cwd, 'shared-session.jsonl');

    let activeOnShared = 0;
    let maxConcurrentOnShared = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolveGate) => {
      releaseFirst = resolveGate;
    });
    let signalFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolveStarted) => {
      signalFirstStarted = resolveStarted;
    });

    const worker: SessionWorkerPort = {
      async runTurn(request) {
        activeOnShared += 1;
        maxConcurrentOnShared = Math.max(maxConcurrentOnShared, activeOnShared);
        if (request.prompt === 'first') {
          signalFirstStarted();
          await firstGate;
        }
        activeOnShared -= 1;
        return { ok: true, response: `done:${request.prompt}` };
      },
    };

    const feishu = createFakeFeishuAdapter();
    const bridge = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu.adapter,
      worker,
      bridgeConfig: { maxConcurrent: 4 },
    });
    await bridge.bindSession('oc_chat_a', sharedFile, 'sess-a');
    await bridge.bindSession('oc_chat_b', sharedFile, 'sess-b');
    await bridge.start();
    try {
      await feishu.deliver(
        feishuMessage({ chatId: 'oc_chat_a', messageId: 'om_a', text: 'first' }),
      );
      await firstStarted;
      await feishu.deliver(
        feishuMessage({ chatId: 'oc_chat_b', messageId: 'om_b', text: 'second' }),
      );
      releaseFirst();
      await bridge.waitForIdle();

      expect(maxConcurrentOnShared).toBe(1);
      expect(feishu.sent.map((item) => item.message.text)).toEqual(['done:first', 'done:second']);
    } finally {
      await bridge.stop();
    }
  });

  it('marks queue-full deliveries failed even if sendReply throws and supports /abort', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-state-');

    let signalStarted!: () => void;
    const started = new Promise<void>((resolveStarted) => {
      signalStarted = resolveStarted;
    });
    let aborted = false;

    const worker: SessionWorkerPort = {
      runTurn: (request) => {
        if (request.prompt !== 'turn 1') {
          return Promise.resolve({ ok: true, response: `done:${request.prompt}` });
        }
        return new Promise((resolveTurn) => {
          signalStarted();
          request.signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              resolveTurn({ ok: false, response: '', error: 'Aborted' });
            },
            { once: true },
          );
        });
      },
    };

    const feishu = createFakeFeishuAdapter();
    const origSend = feishu.adapter.send!;
    feishu.adapter.send = async (msg, signal) => {
      if (msg.text?.includes('Queue full')) {
        throw new Error('simulated queue-full reply failure');
      }
      return origSend(msg, signal);
    };
    const bridge = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu.adapter,
      worker,
      bridgeConfig: { maxQueuePerSender: 1 },
    });
    await bridge.start();
    try {
      await bridge.handleIncoming(
        feishuMessage({ chatId: 'oc_q', messageId: 'om_q1', text: 'turn 1' }),
      );
      await started;
      // Fill the 1-slot queue.
      await bridge.handleIncoming(
        feishuMessage({ chatId: 'oc_q', messageId: 'om_q2', text: 'turn 2' }),
      );
      // Overflow the queue: even when sendReply rejects, failed status must already be recorded.
      await expect(
        bridge.handleIncoming(
          feishuMessage({ chatId: 'oc_q', messageId: 'om_q3', text: 'turn 3' }),
        ),
      ).rejects.toThrow(/simulated queue-full reply failure/);

      const stateAfterOverflow = await bridge.stateStore.read();
      expect(stateAfterOverflow.deliveries['feishu:msg:om_q3']?.status).toBe('failed');

      // /abort stops the running turn.
      await bridge.handleIncoming(
        feishuMessage({ chatId: 'oc_q', messageId: 'om_abort', text: '/abort' }),
      );
      await bridge.waitForIdle();
      expect(aborted).toBe(true);
    } finally {
      await bridge.stop();
    }
  });

  it('enforces atomic single-owner lock and cleans up stale locks from dead processes', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-state-');

    const lock1 = await acquireBridgeLock({
      stateDir,
      cwd,
      adapterName: 'feishu',
      pid: process.pid,
    });
    try {
      const inspected = await inspectBridgeLock(stateDir, 'feishu');
      expect(inspected.running).toBe(true);
      expect(inspected.metadata?.pid).toBe(process.pid);

      await expect(
        acquireBridgeLock({ stateDir, cwd, adapterName: 'feishu', pid: process.pid }),
      ).rejects.toThrow(/already running/);
    } finally {
      await lock1.release();
    }
    expect(existsSync(persistentLockFilePath(stateDir, 'feishu'))).toBe(false);

    const staleLock = await acquireBridgeLock({
      stateDir,
      cwd,
      adapterName: 'feishu',
      pid: 999_999,
      checkAlive: () => false,
    });
    expect(staleLock.metadata.pid).toBe(999_999);

    const takenOver = await acquireBridgeLock({
      stateDir,
      cwd,
      adapterName: 'feishu',
      pid: process.pid,
      checkAlive: (pid) => pid === process.pid,
    });
    expect(takenOver.metadata.pid).toBe(process.pid);
    await takenOver.release();
  });

  it('preserves malformed state files without overwriting them', async () => {
    const stateDir = makeTempDir('pi-channels-state-');
    const store = new PersistentFeishuStateStore(stateDir);
    await store.setBinding({
      chatId: 'oc_ok',
      sessionId: 'sess-ok',
      sessionFile: join(stateDir, 'sess.jsonl'),
    });
    writeFileSync(store.statePath, '{corrupt json', 'utf-8');

    await expect(store.read()).rejects.toThrow(/malformed JSON/);
    await expect(store.update(() => {})).rejects.toThrow(/malformed JSON/);
    expect(readFileSync(store.statePath, 'utf-8')).toBe('{corrupt json');

    const malformedFields = '{"version":1,"bindings":[],"deliveries":null}';
    writeFileSync(store.statePath, malformedFields, 'utf-8');
    await expect(store.read()).rejects.toThrow(/malformed "bindings" field/);
    await expect(store.update(() => {})).rejects.toThrow(/malformed "bindings" field/);
    expect(readFileSync(store.statePath, 'utf-8')).toBe(malformedFields);

    const malformedEntry = '{"version":1,"bindings":{},"deliveries":{"x":null},"seenEventIds":{}}';
    writeFileSync(store.statePath, malformedEntry, 'utf-8');
    await expect(store.read()).rejects.toThrow(/malformed "deliveries\.x" entry/);
    expect(readFileSync(store.statePath, 'utf-8')).toBe(malformedEntry);
  });

  it('exercises defaultPiCliSessionWorker against a real subprocess executable and pre-aborted signal', async () => {
    const cwd = makeTempDir('pi-channels-work-');
    const binDir = makeTempDir('pi-channels-bin-');
    const fakePi = join(binDir, 'fake-pi');
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node\nconsole.log("ARGS:" + process.argv.slice(2).join("|"));\n`,
      'utf-8',
    );
    chmodSync(fakePi, 0o755);

    const sessionFile = join(cwd, 'nested', 'session.jsonl');
    const result = await defaultPiCliSessionWorker.runTurn({
      cwd,
      sessionId: 'sess-real',
      sessionFile,
      prompt: 'hello worker',
      timeoutMs: 10_000,
      model: null,
      provider: null,
      piBin: fakePi,
      env: {},
      extensions: [],
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(true);
    expect(result.response).toContain(`--session|${sessionFile}`);
    expect(result.response).toContain('hello worker');

    // Already-aborted signal must return immediately without spawning.
    const abortedAc = new AbortController();
    abortedAc.abort();
    const abortedResult = await defaultPiCliSessionWorker.runTurn({
      cwd,
      sessionId: 'sess-aborted',
      sessionFile,
      prompt: 'should not spawn',
      timeoutMs: 10_000,
      model: null,
      provider: null,
      piBin: fakePi,
      env: {},
      extensions: [],
      signal: abortedAc.signal,
    });
    expect(abortedResult.ok).toBe(false);
    expect(abortedResult.error).toBe('Aborted');
  });

  it('validates config resolution and CLI argument parsing', () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-state-');

    const bridge = createPersistentFeishuBridgeFromConfig({
      cwd,
      stateDir,
      config: {
        adapters: {
          'feishu-ops': {
            type: 'feishu',
            appId: 'cli_test',
            appSecret: 'sec_test',
            eventMode: 'websocket',
          },
        },
        bridge: {
          enabled: true,
          mode: 'persistent',
          persistentAdapter: 'feishu-ops',
        },
      },
    });
    expect(bridge.adapterName).toBe('feishu-ops');

    expect(() =>
      createPersistentFeishuBridgeFromConfig({
        cwd,
        config: { adapters: {} },
      }),
    ).toThrow(/No adapter/);

    expect(() =>
      createPersistentFeishuBridgeFromConfig({
        cwd,
        config: {
          adapters: { feishu: { type: 'feishu', appId: 'a', appSecret: 'b', eventMode: 'off' } },
        },
      }),
    ).toThrow(/eventMode="off"/);

    expect(
      parseBridgeCliArgs([
        '--cwd',
        cwd,
        '--adapter',
        'feishu-ops',
        '--state-dir',
        './rel-state',
        '--project-trusted',
      ]),
    ).toMatchObject({
      cwd,
      adapterName: 'feishu-ops',
      stateDir: resolve('./rel-state'),
      projectTrusted: true,
      help: false,
    });
    expect(() => parseBridgeCliArgs(['--unknown'])).toThrow(/Unknown argument/);
  });

  it('unblocks stalled adapter.send on replyTimeoutMs, evicts idle sessions, and runs CLI via bin symlink', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-state-');

    let handler: OnIncomingMessage | null = null;
    const stalledAdapter: ChannelAdapter = {
      direction: 'bidirectional',
      async start(onMessage) {
        handler = onMessage;
      },
      async stop() {
        handler = null;
      },
      send: () => new Promise<void>(() => {}),
    };

    const bridge = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: stalledAdapter,
      replyTimeoutMs: 50,
      worker: { runTurn: async () => ({ ok: true, response: 'hi' }) },
    });
    await bridge.start();
    try {
      await handler!(feishuMessage({ chatId: 'oc_stall', messageId: 'om_stall_1', text: 'hello' }));
      await bridge.waitForIdle();
      expect(bridge.stats().activePrompts).toBe(0);
      expect(bridge.stats().sessions).toBe(0);
      const persisted = await bridge.stateStore.read();
      expect(persisted.deliveries['feishu:msg:om_stall_1']?.status).toBe('failed');
    } finally {
      await bridge.stop();
    }

    // Concurrent stop() calls must coalesce onto one in-flight shutdown so the adapter
    // is not torn down while the active turn is still draining.
    let releaseTurn!: () => void;
    let turnRunning = false;
    let adapterStoppedWhileRunning = false;
    let stopCalls = 0;
    let stopHandler: OnIncomingMessage | null = null;
    const stopTestAdapter: ChannelAdapter = {
      direction: 'bidirectional',
      async start(onMessage) {
        stopHandler = onMessage;
      },
      async stop() {
        stopCalls++;
        if (turnRunning) adapterStoppedWhileRunning = true;
      },
      async send() {},
    };
    const concurrentStopBridge = new PersistentFeishuBridge({
      cwd,
      stateDir: makeTempDir('pi-channels-stop-state-'),
      adapter: stopTestAdapter,
      shutdownTimeoutMs: 5_000,
      worker: {
        runTurn: async () => {
          turnRunning = true;
          await new Promise<void>((r) => {
            releaseTurn = r;
          });
          turnRunning = false;
          return { ok: true, response: 'done' };
        },
      },
    });
    await concurrentStopBridge.start();
    await stopHandler!(feishuMessage({ chatId: 'oc_stop', messageId: 'om_stop_1', text: 'run' }));
    await vi.waitFor(() => expect(turnRunning).toBe(true));
    const stopA = concurrentStopBridge.stop();
    const stopB = concurrentStopBridge.stop();
    await new Promise((r) => setTimeout(r, 20));
    expect(adapterStoppedWhileRunning).toBe(false);
    expect(stopCalls).toBe(0);
    releaseTurn();
    await Promise.all([stopA, stopB]);
    expect(adapterStoppedWhileRunning).toBe(false);
    expect(stopCalls).toBe(1);

    // Verify bin symlink execution of the built CLI script via stderr usage output.
    const distCli = fileURLToPath(new URL('../../dist/persistent-bridge-cli.js', import.meta.url));
    if (existsSync(distCli)) {
      const binDir = makeTempDir('pi-channels-symlink-bin-');
      const symlinkPath = join(binDir, 'pi-channels-bridge');
      symlinkSync(distCli, symlinkPath);
      const res = spawnSync(process.execPath, [symlinkPath, '--help'], {
        encoding: 'utf-8',
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).toContain('Usage: pi-channels-bridge');
    }
  });

  it('supports built-in /status and /new commands on the persistent bridge', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-state-');
    const sessionFile = join(cwd, 'bound-reset.jsonl');
    writeFileSync(sessionFile, '{"type":"session"}\n', 'utf-8');

    const feishu = createFakeFeishuAdapter();
    const bridge = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu.adapter,
      worker: { runTurn: vi.fn(async () => ({ ok: true, response: 'ok' })) },
    });
    await bridge.bindSession('oc_cmd', sessionFile, 'sess-cmd');
    await bridge.start();
    try {
      await feishu.deliver(
        feishuMessage({ chatId: 'oc_cmd', messageId: 'om_s1', text: '/status' }),
      );
      await bridge.waitForIdle();
      expect(feishu.sent.at(-1)?.message.text).toContain('Persistent Feishu bridge status');

      await feishu.deliver(feishuMessage({ chatId: 'oc_cmd', messageId: 'om_n1', text: '/new' }));
      await bridge.waitForIdle();
      // /new on a bound chat unbinds it and preserves the bound interactive session file.
      expect(feishu.sent.at(-1)?.message.text).toBe(
        'Session reset (unbound; preserved bound session file).',
      );
      expect(existsSync(sessionFile)).toBe(true);
      expect((await bridge.stateStore.read()).bindings.oc_cmd).toBeUndefined();

      // /new on an unbound chat deletes its bridge-owned deterministic session file.
      await feishu.deliver(feishuMessage({ chatId: 'oc_cmd', messageId: 'om_n2', text: '/new' }));
      await bridge.waitForIdle();
      expect(feishu.sent.at(-1)?.message.text).toBe('Session reset.');

      // /new in a bound thread (sender = chatId:threadId) preserves the bound thread file
      // and removes only the thread binding key.
      const threadFile = join(cwd, 'bound-thread.jsonl');
      writeFileSync(threadFile, '{"type":"session"}\n', 'utf-8');
      await bridge.bindSession('oc_cmd:om_root_1', threadFile, 'sess-thread');
      await feishu.deliver(
        feishuMessage({
          chatId: 'oc_cmd',
          sender: 'oc_cmd:om_root_1',
          messageId: 'om_n3',
          text: '/new',
        }),
      );
      await bridge.waitForIdle();
      expect(feishu.sent.at(-1)?.message.text).toBe(
        'Session reset (unbound; preserved bound session file).',
      );
      expect(existsSync(threadFile)).toBe(true);
      expect((await bridge.stateStore.read()).bindings['oc_cmd:om_root_1']).toBeUndefined();
    } finally {
      await bridge.stop();
    }
  });

  it('isolates adapter filenames without collisions, protects remote-host locks, and coordinates start/stop races', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-remote-lock-');

    // Distinct adapter names with punctuation must never collide on state or lock files.
    expect(persistentStateFilePath(stateDir, 'feishu')).toBe(join(stateDir, 'state.json'));
    expect(persistentLockFilePath(stateDir, 'feishu')).toBe(join(stateDir, 'feishu-bridge.lock'));
    expect(persistentStateFilePath(stateDir, 'ops+a')).not.toBe(
      persistentStateFilePath(stateDir, 'ops_a'),
    );
    expect(persistentLockFilePath(stateDir, 'ops+a')).not.toBe(
      persistentLockFilePath(stateDir, 'ops_a'),
    );

    const lockPath = persistentLockFilePath(stateDir, 'feishu');
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 999_999,
        nonce: 'remote-nonce',
        startedAt: new Date().toISOString(),
        cwd,
        adapterName: 'feishu',
        hostname: 'other-container-host.invalid',
      }),
      'utf-8',
    );
    const inspected = await inspectBridgeLock(stateDir, 'feishu', () => false);
    expect(inspected.running).toBe(true);
    expect(inspected.stale).toBe(false);
    await expect(
      acquireBridgeLock({ stateDir, cwd, adapterName: 'feishu', checkAlive: () => false }),
    ).rejects.toThrow(/already running/);

    // stop() called while start() is awaiting markInterruptedOnStartup must prevent adapter.start().
    const raceStateDir = makeTempDir('pi-channels-race-state-');
    const store = new PersistentFeishuStateStore(raceStateDir, 'feishu');
    let releaseStartup!: () => void;
    let markScanEntered!: () => void;
    const scanEntered = new Promise<void>((r) => {
      markScanEntered = r;
    });
    vi.spyOn(store, 'markInterruptedOnStartup').mockImplementation(
      () =>
        new Promise<number>((resolveStartup) => {
          releaseStartup = () => resolveStartup(0);
          markScanEntered();
        }),
    );
    const adapterStart = vi.fn(async () => {});
    const adapterStop = vi.fn(async () => {});
    const raceBridge = new PersistentFeishuBridge({
      cwd,
      stateDir: raceStateDir,
      stateStore: store,
      adapter: {
        direction: 'bidirectional',
        start: adapterStart,
        stop: adapterStop,
        send: async () => {},
      },
    });
    const startP = raceBridge.start();
    await scanEntered;
    const stopP = raceBridge.stop();
    releaseStartup();
    await Promise.all([startP, stopP]);
    expect(adapterStart).not.toHaveBeenCalled();
    expect(raceBridge.isRunning()).toBe(false);

    // Concurrent start() callers must join the same in-flight startup and observe the same rejection.
    let rejectAdapterStart!: (err: Error) => void;
    let markAdapterEntered!: () => void;
    const adapterEntered = new Promise<void>((r) => {
      markAdapterEntered = r;
    });
    const failingBridge = new PersistentFeishuBridge({
      cwd,
      stateDir: makeTempDir('pi-channels-fail-start-'),
      adapter: {
        direction: 'bidirectional',
        start: () =>
          new Promise<void>((_res, rej) => {
            rejectAdapterStart = rej;
            markAdapterEntered();
          }),
        stop: async () => {},
        send: async () => {},
      },
    });
    const firstStart = failingBridge.start();
    await adapterEntered;
    const secondStart = failingBridge.start();
    rejectAdapterStart(new Error('port already in use'));
    await expect(firstStart).rejects.toThrow(/port already in use/);
    await expect(secondStart).rejects.toThrow(/port already in use/);
    expect(failingBridge.isRunning()).toBe(false);
  });
});
