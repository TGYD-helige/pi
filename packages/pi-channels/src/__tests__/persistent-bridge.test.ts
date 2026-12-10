import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PersistentFeishuBridge,
  type SessionWorkerPort,
  type SessionWorkerRequest,
} from '../persistent-bridge.js';
import {
  acquireBridgeLock,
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

function createFakeFeishuAdapter() {
  let handler: OnIncomingMessage | null = null;
  const sent: ChannelMessage[] = [];
  let startCount = 0;
  let stopCount = 0;

  const adapter: ChannelAdapter = {
    direction: 'bidirectional',
    async start(onMessage: OnIncomingMessage) {
      startCount += 1;
      handler = onMessage;
    },
    async stop() {
      stopCount += 1;
      handler = null;
    },
    async send(message: ChannelMessage) {
      sent.push(message);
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
    async simulateReconnect() {
      // Simulates SDK websocket reconnect while keeping the same registered listener.
      if (!handler) throw new Error('Adapter is not listening');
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

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'pi-channels-persistent-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes an inbound Feishu message to the bound session and replies while CLI is closed', async () => {
    const cwd = makeTempDir();
    const stateDir = join(cwd, '.pi', 'channel-bridge');
    const boundSessionFile = join(cwd, '.pi', 'sessions', 'my-interactive-session.jsonl');

    // Simulate interactive CLI binding a Feishu chat before exiting.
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
      expect(feishu.sent[0]).toMatchObject({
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

  it('does not process the same delivered message twice across WebSocket reconnects or full bridge restarts', async () => {
    const cwd = makeTempDir();
    const stateDir = join(cwd, '.pi', 'channel-bridge');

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

    // Simulate WebSocket reconnect redelivering the exact same message while running.
    await feishu1.simulateReconnect();
    await feishu1.deliver(firstMsg);
    await bridge1.waitForIdle();

    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(feishu1.sent).toHaveLength(1);
    expect(bridge1.stats().duplicatesSkipped).toBe(1);

    await bridge1.stop();

    // Start a brand-new bridge instance against the same state directory (simulating restart).
    const feishu2 = createFakeFeishuAdapter();
    const bridge2 = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu2.adapter,
      worker,
    });
    await bridge2.start();
    try {
      // Feishu redelivers the previously answered message after restart.
      await feishu2.deliver(firstMsg);
      await bridge2.waitForIdle();
      expect(runTurn).toHaveBeenCalledTimes(1);
      expect(feishu2.sent).toHaveLength(0);
      expect(bridge2.stats().duplicatesSkipped).toBe(1);

      // A genuinely new message after restart IS processed normally.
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
      expect(feishu2.sent[0]?.text).toBe('Reply to: Check logs');
    } finally {
      await bridge2.stop();
    }
  });

  it('marks mid-flight deliveries as interrupted on restart and refuses duplicate replay', async () => {
    const cwd = makeTempDir();
    const stateDir = join(cwd, '.pi', 'channel-bridge');

    let releaseTurn: (() => void) | undefined;
    const worker1: SessionWorkerPort = {
      runTurn: () =>
        new Promise((resolveTurn) => {
          releaseTurn = () => resolveTurn({ ok: false, response: '', error: 'Aborted' });
        }),
    };

    const feishu1 = createFakeFeishuAdapter();
    const bridge1 = new PersistentFeishuBridge({
      cwd,
      stateDir,
      adapter: feishu1.adapter,
      worker: worker1,
      shutdownTimeoutMs: 50,
    });
    await bridge1.start();

    const inflightMsg = feishuMessage({
      chatId: 'oc_crash',
      messageId: 'om_crash_1',
      text: 'Long side-effecting job',
    });
    await feishu1.deliver(inflightMsg);
    // Allow admission & state write to finish before stopping mid-flight.
    await new Promise((r) => setTimeout(r, 20));
    await bridge1.stop();
    releaseTurn?.();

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

      // Redelivery after crash/restart must not execute the side-effecting turn again.
      await feishu2.deliver(inflightMsg);
      await bridge2.waitForIdle();
      expect(runTurn2).not.toHaveBeenCalled();
    } finally {
      await bridge2.stop();
    }
  });

  it('enforces a single-owner lock and cleans up stale locks from dead processes', async () => {
    const cwd = makeTempDir();
    const stateDir = join(cwd, '.pi', 'channel-bridge');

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

    // Plant a stale lock with a non-existent PID and verify takeover.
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
    const cwd = makeTempDir();
    const stateDir = join(cwd, '.pi', 'channel-bridge');
    const store = new PersistentFeishuStateStore(stateDir);
    await store.setBinding({
      chatId: 'oc_ok',
      sessionId: 'sess-ok',
      sessionFile: join(cwd, 'sess.jsonl'),
    });
    // Corrupt state.json on disk.
    writeFileSync(store.statePath, '{corrupt json', 'utf-8');

    await expect(store.read()).rejects.toThrow(/malformed JSON/);
    await expect(store.update(() => {})).rejects.toThrow(/malformed JSON/);
    expect(readFileSync(store.statePath, 'utf-8')).toBe('{corrupt json');
  });

  it('supports built-in /status and /new commands on the persistent bridge', async () => {
    const cwd = makeTempDir();
    const stateDir = join(cwd, '.pi', 'channel-bridge');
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
      expect(feishu.sent.at(-1)?.text).toContain('Persistent Feishu bridge status');

      await feishu.deliver(feishuMessage({ chatId: 'oc_cmd', messageId: 'om_n1', text: '/new' }));
      await bridge.waitForIdle();
      expect(feishu.sent.at(-1)?.text).toBe('Session reset.');
      expect(existsSync(sessionFile)).toBe(false);
    } finally {
      await bridge.stop();
    }
  });
});
