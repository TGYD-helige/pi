import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
  activeWorkerLockPath,
  defaultPersistentStateDir,
  inspectBridgeLock,
  isProcessAlive,
  PersistentFeishuStateStore,
  persistentLockFilePath,
  persistentStateFilePath,
  reapOrphanedWorkers,
  recordActiveWorker,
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
      // /new on a bound chat switches to a fresh bridge-owned session and preserves the bound file.
      expect(feishu.sent.at(-1)?.message.text).toBe(
        'Session reset (switched to a new bridge session; preserved bound session file).',
      );
      expect(existsSync(sessionFile)).toBe(true);
      const chatResetBinding = (await bridge.stateStore.read()).bindings.oc_cmd;
      expect(chatResetBinding?.bridgeOwned).toBe(true);
      expect(chatResetBinding?.sessionFile).not.toBe(sessionFile);

      // A subsequent /new deletes the bridge-owned session file cleanly.
      await feishu.deliver(feishuMessage({ chatId: 'oc_cmd', messageId: 'om_n2', text: '/new' }));
      await bridge.waitForIdle();
      expect(feishu.sent.at(-1)?.message.text).toBe('Session reset.');

      // /new in a bound thread (sender = chatId:threadId) switches to a fresh bridge-owned thread
      // session and preserves the bound thread file without affecting any parent chat session.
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
        'Session reset (switched to a new bridge session; preserved bound session file).',
      );
      expect(existsSync(threadFile)).toBe(true);
      const threadResetBinding = (await bridge.stateStore.read()).bindings['oc_cmd:om_root_1'];
      expect(threadResetBinding?.bridgeOwned).toBe(true);
      expect(threadResetBinding?.sessionFile).not.toBe(threadFile);

      // When BOTH a chat-wide binding and a thread binding exist, /new in the thread installs
      // a bridge-owned thread override so subsequent thread turns do not fall back to the chat-wide binding.
      const chatWideFile = join(cwd, 'chat-wide.jsonl');
      const threadOverrideFile = join(cwd, 'thread-bound.jsonl');
      writeFileSync(chatWideFile, '{"type":"session"}\n', 'utf-8');
      writeFileSync(threadOverrideFile, '{"type":"session"}\n', 'utf-8');
      await bridge.bindSession('oc_both', chatWideFile, 'sess-chat-wide');
      await bridge.bindSession('oc_both:om_t1', threadOverrideFile, 'sess-thread-bound');
      await feishu.deliver(
        feishuMessage({
          chatId: 'oc_both',
          sender: 'oc_both:om_t1',
          messageId: 'om_n4',
          text: '/new',
        }),
      );
      await bridge.waitForIdle();
      expect(existsSync(threadOverrideFile)).toBe(true);
      const afterThreadReset = (await bridge.stateStore.read()).bindings['oc_both:om_t1'];
      expect(afterThreadReset?.bridgeOwned).toBe(true);
      expect(afterThreadReset?.sessionFile).not.toBe(chatWideFile);
      expect((await bridge.stateStore.read()).bindings.oc_both?.sessionFile).toBe(chatWideFile);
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
    const longAdapter = 'a'.repeat(240);
    const longStateFile = persistentStateFilePath(stateDir, longAdapter).split('/').pop()!;
    expect(Buffer.byteLength(`${longStateFile}.lock.reclaim`, 'utf8')).toBeLessThan(128);

    // Invalid negative timeoutMs is rejected before spawning.
    const invalidTimeoutRes = await defaultPiCliSessionWorker.runTurn({
      cwd,
      sessionId: 'sess-neg',
      sessionFile: join(cwd, 'neg.jsonl'),
      prompt: 'hi',
      timeoutMs: -1,
      model: null,
      provider: null,
      piBin: 'pi',
      env: {},
      extensions: [],
      signal: new AbortController().signal,
    });
    expect(invalidTimeoutRes.ok).toBe(false);
    expect(invalidTimeoutRes.error).toMatch(/Invalid timeoutMs/);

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

  it('rejects malformed binding fields, handles concurrent rebind & second /new on bridgeOwned thread, and reclaims corrupt locks past grace', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-edge-state-');
    const store = new PersistentFeishuStateStore(stateDir, 'feishu');

    // Malformed bridgeOwned / empty revision must be rejected without overwriting state.json.
    const badBridgeOwned = JSON.stringify({
      version: 1,
      bindings: {
        oc_bad: {
          chatId: 'oc_bad',
          sessionId: 's1',
          sessionFile: join(cwd, 'a.jsonl'),
          updatedAt: new Date().toISOString(),
          bridgeOwned: 'false',
        },
      },
      deliveries: {},
      seenEventIds: {},
    });
    writeFileSync(store.statePath, badBridgeOwned, 'utf-8');
    await expect(store.read()).rejects.toThrow(/malformed "bindings\.oc_bad" entry/);
    rmSync(store.statePath, { force: true });

    // Reclaim corrupt lock & dead .reclaim guard past corruptGraceMs.
    const lockPath = persistentLockFilePath(stateDir, 'feishu');
    writeFileSync(lockPath, '{corrupt', 'utf-8');
    writeFileSync(
      `${lockPath}.reclaim`,
      JSON.stringify({
        pid: 999_999,
        nonce: 'dead-guard',
        startedAt: new Date().toISOString(),
        cwd,
        adapterName: 'reclaim',
      }),
      'utf-8',
    );
    const acquired = await acquireBridgeLock({
      stateDir,
      cwd,
      adapterName: 'feishu',
      corruptGraceMs: 40,
      checkAlive: (pid) => pid === process.pid,
    });
    expect(acquired.metadata.pid).toBe(process.pid);
    await acquired.release();

    // Concurrent rebind during /new preserves the replacement binding (even to the same file
    // with a different sessionId) and reports it accurately; second /new on a bridgeOwned thread
    // deletes its bridge-owned file.
    const boundFile = join(cwd, 'rebind-target.jsonl');
    writeFileSync(boundFile, '{"type":"session"}\n', 'utf-8');
    let releaseTurn!: () => void;
    let markTurnStarted!: () => void;
    const turnStarted = new Promise<void>((r) => {
      markTurnStarted = r;
    });
    const feishu = createFakeFeishuAdapter();
    const bridge = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu.adapter,
      worker: {
        runTurn: async () => {
          markTurnStarted();
          await new Promise<void>((r) => {
            releaseTurn = r;
          });
          return { ok: true, response: 'done' };
        },
      },
    });
    await bridge.bindSession('oc_rebind', boundFile, 'sess-v1');
    await bridge.start();
    try {
      await feishu.deliver(
        feishuMessage({ chatId: 'oc_rebind', messageId: 'om_rb_1', text: 'slow' }),
      );
      await turnStarted;

      // Start /new while turn is running, then rebind to the SAME file with a new sessionId before turn exits.
      const newPromise = feishu.deliver(
        feishuMessage({ chatId: 'oc_rebind', messageId: 'om_rb_new', text: '/new' }),
      );
      await new Promise((r) => setTimeout(r, 20));
      await bridge.bindSession('oc_rebind', boundFile, 'sess-v2');
      releaseTurn();
      await newPromise;
      await bridge.waitForIdle();

      expect(feishu.sent.at(-1)?.message.text).toContain('binding was updated concurrently');
      expect((await bridge.stateStore.read()).bindings.oc_rebind?.sessionId).toBe('sess-v2');
      expect(existsSync(boundFile)).toBe(true);

      // Second /new on a bridgeOwned thread binding deletes its bridge-owned session file.
      const chatFile = join(cwd, 'chat-parent.jsonl');
      const threadFile = join(cwd, 'thread-orig.jsonl');
      writeFileSync(chatFile, '{"type":"session"}\n', 'utf-8');
      writeFileSync(threadFile, '{"type":"session"}\n', 'utf-8');
      await bridge.bindSession('oc_th', chatFile, 'sess-chat');
      await bridge.bindSession('oc_th:om_t1', threadFile, 'sess-th-orig');
      await feishu.deliver(
        feishuMessage({
          chatId: 'oc_th',
          sender: 'oc_th:om_t1',
          messageId: 'om_th_new1',
          text: '/new',
        }),
      );
      await bridge.waitForIdle();
      const bridgeOwnedFile =
        (await bridge.stateStore.read()).bindings['oc_th:om_t1']?.sessionFile ?? '';
      expect(bridgeOwnedFile).not.toBe('');
      mkdirSync(dirname(bridgeOwnedFile), { recursive: true });
      writeFileSync(bridgeOwnedFile, '{"type":"session"}\n', 'utf-8');
      await feishu.deliver(
        feishuMessage({
          chatId: 'oc_th',
          sender: 'oc_th:om_t1',
          messageId: 'om_th_new2',
          text: '/new',
        }),
      );
      await bridge.waitForIdle();
      expect(feishu.sent.at(-1)?.message.text).toBe('Session reset.');
      expect(existsSync(bridgeOwnedFile)).toBe(false);
      expect(existsSync(threadFile)).toBe(true);
    } finally {
      await bridge.stop();
    }
  });

  it('retains lock across shutdownTimeoutMs until slow worker settles and validates non-finite/zero timeoutMs', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-drain-timeout-');

    // Validate NaN / Infinity rejected before spawn, while 0 allows normal completion.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await defaultPiCliSessionWorker.runTurn({
        cwd,
        sessionId: 'sess-bad-t',
        sessionFile: join(cwd, 'bad-t.jsonl'),
        prompt: 'hi',
        timeoutMs: bad,
        model: null,
        provider: null,
        piBin: 'pi',
        env: {},
        extensions: [],
        signal: new AbortController().signal,
      });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/Invalid timeoutMs/);
    }

    const binDir = makeTempDir('pi-channels-zero-bin-');
    const okBin = join(binDir, 'ok-pi');
    writeFileSync(okBin, '#!/usr/bin/env node\nconsole.log("ok-zero");\n', 'utf-8');
    chmodSync(okBin, 0o755);
    const zeroRes = await defaultPiCliSessionWorker.runTurn({
      cwd,
      sessionId: 'sess-zero-t',
      sessionFile: join(cwd, 'zero-t.jsonl'),
      prompt: 'hi',
      timeoutMs: 0,
      model: null,
      provider: null,
      piBin: okBin,
      env: {},
      extensions: [],
      signal: new AbortController().signal,
    });
    expect(zeroRes).toEqual({ ok: true, response: 'ok-zero' });

    // shutdownTimeoutMs: lock stays held while worker runs, second stop() is a safe no-op,
    // and waitForLockRelease() resolves only after the worker settles and unlocks.
    let releaseSlow!: () => void;
    let markSlowEntered!: () => void;
    const slowEntered = new Promise<void>((r) => {
      markSlowEntered = r;
    });
    const feishu = createFakeFeishuAdapter();
    const bridge = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu.adapter,
      shutdownTimeoutMs: 40,
      worker: {
        runTurn: async () => {
          markSlowEntered();
          await new Promise<void>((r) => {
            releaseSlow = r;
          });
          return { ok: true, response: 'late' };
        },
      },
    });
    await bridge.start();
    // waitForLockRelease() on a running bridge must be a no-op and must not drop the lock.
    await bridge.waitForLockRelease();
    expect(bridge.hasActiveLock()).toBe(true);
    await feishu.deliver(
      feishuMessage({ chatId: 'oc_slow', messageId: 'om_slow_1', text: 'hold' }),
    );
    await slowEntered;

    // Calling waitForLockRelease() concurrently with an in-flight stop() must NOT unlock
    // while the slow worker is still running.
    const stopP = bridge.stop();
    const concurrentWaitP = bridge.waitForLockRelease();
    await stopP;
    expect(bridge.hasActiveLock()).toBe(true);
    // Second stop() while draining must not prematurely release lock or re-stop adapter.
    await bridge.stop();
    expect(bridge.hasActiveLock()).toBe(true);
    expect(feishu.stopCount).toBe(1);

    releaseSlow();
    await concurrentWaitP;
    expect(bridge.hasActiveLock()).toBe(false);
    expect((await inspectBridgeLock(stateDir, 'feishu')).running).toBe(false);
  });

  it('reroutes messages queued during /new onto the fresh bridge-owned session file', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-reset-reroute-');
    const boundFile = join(cwd, 'bound-operator.jsonl');
    writeFileSync(boundFile, '{"type":"session","id":"bound"}\n', 'utf-8');

    const store = new PersistentFeishuStateStore(stateDir, 'feishu');
    await store.setBinding({
      chatId: 'oc_reroute',
      sessionId: 'sess-bound',
      sessionFile: boundFile,
    });

    const seenRequests: SessionWorkerRequest[] = [];
    let releaseFirstTurn!: () => void;
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((r) => {
      markFirstEntered = r;
    });

    const feishu = createFakeFeishuAdapter();
    const bridge = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu.adapter,
      bridgeConfig: { maxConcurrent: 2 },
      worker: {
        runTurn: async (req) => {
          seenRequests.push(req);
          if (seenRequests.length === 1) {
            markFirstEntered();
            await new Promise<void>((r) => {
              releaseFirstTurn = r;
            });
            return { ok: false, response: '(aborted)', error: 'Aborted' };
          }
          await new Promise((r) => setTimeout(r, 15));
          return { ok: true, response: `reply:${req.prompt}` };
        },
      },
    });

    await bridge.start();
    try {
      await feishu.deliver(
        feishuMessage({ chatId: 'oc_reroute', messageId: 'om_rr_1', text: 'first slow turn' }),
      );
      await firstEntered;

      // Start /new while the first turn is still draining.
      const resetDeliver = feishu.deliver(
        feishuMessage({ chatId: 'oc_reroute', messageId: 'om_rr_new', text: '/new' }),
      );
      await new Promise((r) => setTimeout(r, 20));

      // Queue multiple follow-up messages while /new is still waiting for the aborted turn to exit.
      await feishu.deliver(
        feishuMessage({ chatId: 'oc_reroute', messageId: 'om_rr_2', text: 'after reset 1' }),
      );
      await feishu.deliver(
        feishuMessage({ chatId: 'oc_reroute', messageId: 'om_rr_3', text: 'after reset 2' }),
      );
      await feishu.deliver(
        feishuMessage({ chatId: 'oc_reroute', messageId: 'om_rr_4', text: 'after reset 3' }),
      );

      // Now let the aborted first turn finish so /new switches the binding, and immediately deliver
      // a post-reset message `after reset 4` that must NOT jump ahead of `after reset 2` / `3`.
      releaseFirstTurn();
      await resetDeliver;
      await feishu.deliver(
        feishuMessage({ chatId: 'oc_reroute', messageId: 'om_rr_5', text: 'after reset 4' }),
      );
      await vi.waitFor(() => {
        expect(feishu.sent.some((item) => item.message.text === 'reply:after reset 4')).toBe(true);
      });

      expect(seenRequests.map((r) => r.prompt)).toEqual([
        'first slow turn',
        'after reset 1',
        'after reset 2',
        'after reset 3',
        'after reset 4',
      ]);
      expect(resolve(seenRequests[0]!.sessionFile)).toBe(resolve(boundFile));
      expect(existsSync(boundFile)).toBe(true);

      const finalState = await store.read();
      const freshBinding = finalState.bindings.oc_reroute;
      expect(freshBinding?.bridgeOwned).toBe(true);
      for (const req of seenRequests.slice(1)) {
        expect(resolve(req.sessionFile)).toBe(resolve(freshBinding!.sessionFile));
        expect(resolve(req.sessionFile)).not.toBe(resolve(boundFile));
      }
      expect(resolve(finalState.deliveries['feishu:msg:om_rr_2']!.sessionFile)).toBe(
        resolve(freshBinding!.sessionFile),
      );
    } finally {
      await bridge.stop();
    }
  });

  it('reaps orphaned detached workers on startup before accepting new work', async () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-orphan-reap-');
    const orphanSessionFile = join(cwd, 'orphan-session.jsonl');

    const spawnedPids: number[] = [];
    try {
      const spawnIdleChild = (): number => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
          detached: process.platform !== 'win32',
          stdio: 'ignore',
        });
        const pid = child.pid;
        if (typeof pid === 'number' && pid > 1) {
          spawnedPids.push(pid);
        }
        expect(typeof pid).toBe('number');
        expect(pid).toBeGreaterThan(1);
        return pid!;
      };

      const orphanPid = spawnIdleChild();
      const siblingPid = spawnIdleChild();
      const unrelatedPid = spawnIdleChild();

      const workerLock = await recordActiveWorker({
        stateDir,
        adapterName: 'feishu',
        pid: orphanPid,
        ...(process.platform !== 'win32' ? { pgid: orphanPid } : {}),
        sessionFile: orphanSessionFile,
      });
      const siblingLock = await recordActiveWorker({
        stateDir,
        adapterName: 'feishu-ops',
        pid: siblingPid,
        ...(process.platform !== 'win32' ? { pgid: siblingPid } : {}),
        sessionFile: join(cwd, 'sibling-session.jsonl'),
      });
      // Simulate OS PID reuse: lock points at `unrelatedPid` but with a mismatched processIdentity.
      const reusedLock = await recordActiveWorker({
        stateDir,
        adapterName: 'feishu',
        pid: unrelatedPid,
        ...(process.platform !== 'win32' ? { pgid: unrelatedPid } : {}),
        processIdentity: 'posix:Mon Jan 01 00:00:00 2000 /usr/bin/old-worker',
        sessionFile: join(cwd, 'reused-pid-session.jsonl'),
      });
      expect(workerLock).toBe(activeWorkerLockPath(stateDir, 'feishu', orphanSessionFile));
      expect(existsSync(workerLock)).toBe(true);
      expect(existsSync(siblingLock)).toBe(true);
      expect(existsSync(reusedLock)).toBe(true);
      expect(isProcessAlive(orphanPid)).toBe(true);
      expect(isProcessAlive(siblingPid)).toBe(true);
      expect(isProcessAlive(unrelatedPid)).toBe(true);

      // Failed identity lookup while worker is still alive must retain the lock and refuse startup.
      await expect(
        reapOrphanedWorkers(stateDir, 'feishu', {
          getProcessIdentity: async () => null,
        }),
      ).rejects.toThrow(/process identity could not be verified/i);
      expect(existsSync(workerLock)).toBe(true);
      expect(isProcessAlive(orphanPid)).toBe(true);

      const feishu = createFakeFeishuAdapter();
      const events: string[] = [];
      const bridge = new PersistentFeishuBridge({
        cwd,
        stateDir,
        adapter: feishu.adapter,
        log: (event) => events.push(event),
        worker: {
          runTurn: async () => ({ ok: true, response: 'fresh' }),
        },
      });

      await bridge.start();
      try {
        expect(isProcessAlive(orphanPid)).toBe(false);
        expect(existsSync(workerLock)).toBe(false);
        // Sibling adapter's worker and lock must not be touched by `feishu` startup.
        expect(isProcessAlive(siblingPid)).toBe(true);
        expect(existsSync(siblingLock)).toBe(true);
        // Unrelated live process with mismatched identity must NOT be killed, while stale lock is cleaned.
        expect(isProcessAlive(unrelatedPid)).toBe(true);
        expect(existsSync(reusedLock)).toBe(false);
        expect(events).toContain('persistent-bridge-reaped-orphaned-workers');
      } finally {
        await bridge.stop();
      }
    } finally {
      for (const pid of spawnedPids) {
        if (isProcessAlive(pid)) {
          try {
            if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL');
            else process.kill(pid, 'SIGKILL');
          } catch {
            // Already dead
          }
        }
      }
    }
  });

  it('rejects nonpositive or noninteger bridge.maxConcurrent', () => {
    const cwd = makeTempDir();
    const stateDir = makeTempDir('pi-channels-bad-concurrency-');
    const feishu = createFakeFeishuAdapter();
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(
        () =>
          new PersistentFeishuBridge({
            cwd,
            stateDir,
            adapter: feishu.adapter,
            bridgeConfig: { maxConcurrent: bad },
          }),
      ).toThrow(/Invalid bridge\.maxConcurrent/);
    }
  });
});
