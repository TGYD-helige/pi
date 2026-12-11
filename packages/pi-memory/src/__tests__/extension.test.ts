import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import memoryExtension from '../extension.js';
import { MemoryStore } from '../store.js';

const { runDreamMock } = vi.hoisted(() => ({
  runDreamMock: vi.fn(),
}));

vi.mock('../dream.js', () => ({
  runDream: runDreamMock,
}));
const TEST_ROOT = path.join(tmpdir(), 'pi-memory-extension-test');

describe('memoryExtension', () => {
  beforeEach(() => {
    mkdirSync(TEST_ROOT, { recursive: true });
    runDreamMock.mockReset().mockResolvedValue(false);
  });

  afterEach(() => {
    rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('starts dreaming and ignores late failures after session shutdown', async () => {
    let finishDream: (() => void) | undefined;
    runDreamMock.mockReturnValue(
      new Promise<boolean>((_resolve, reject) => {
        finishDream = () => reject(new Error('late dream failure'));
      }),
    );
    const dir = path.join(TEST_ROOT, `dream-${Date.now()}`);
    const store = new MemoryStore({ dir });
    await store.loadFromDisk();

    const eventHandlers: Record<
      string,
      Array<(event: unknown, ctx: unknown) => Promise<void>>
    > = {};
    const pi = {
      on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => {
        eventHandlers[event] ??= [];
        eventHandlers[event].push(handler);
      },
      registerMcpServer: vi.fn(),
      registerTool: vi.fn(),
      registerCommand: vi.fn(),
      appendEntry: vi.fn(),
    };
    const ctx = {
      cwd: dir,
      signal: new AbortController().signal,
      sessionManager: {
        getSessionDir: () => path.join(dir, 'sessions'),
        getBranch: () => [],
        getEntries: () => [],
        getSessionId: () => 'test-session',
      },
      ui: { notify: vi.fn(), setStatus: vi.fn() },
      modelRegistry: { find: () => null, getApiKeyAndHeaders: async () => ({ ok: false }) },
    };

    memoryExtension(pi as never, {
      store,
      dataDir: dir,
      dreaming: { minHoursSinceLastRun: 12 },
    });
    for (const handler of eventHandlers.session_start ?? []) {
      await handler({}, ctx);
    }

    expect(runDreamMock).toHaveBeenCalledWith({
      dreaming: { minHoursSinceLastRun: 12 },
      includeGlobalSessions: false,
      memoryDir: dir,
      modelRegistry: ctx.modelRegistry,
      sessionDir: path.join(dir, 'sessions'),
      signal: expect.any(AbortSignal),
    });
    const dreamSignal = runDreamMock.mock.calls[0]![0].signal as AbortSignal;
    expect(dreamSignal.aborted).toBe(false);
    for (const handler of eventHandlers.session_shutdown ?? []) await handler({}, ctx);
    expect(dreamSignal.aborted).toBe(true);
    Object.defineProperty(ctx, 'signal', {
      get: () => {
        throw new Error('stale context');
      },
    });
    Object.defineProperty(ctx, 'ui', {
      get: () => {
        throw new Error('stale UI');
      },
    });
    finishDream?.();
    await new Promise((resolve) => setImmediate(resolve));
  });

  it.each([
    'default',
    'project-only',
    'same-model',
    'omitted-model',
    'different-model',
  ])('uses the global store and binds evidence to the approved model (%s)', async (mode) => {
    const projectSettings = mode !== 'default';
    const approvedModel = { provider: 'approved', model: 'reviewer' };
    const projectModel =
      mode === 'different-model' ? { provider: 'other', model: 'reviewer' } : approvedModel;
    const dir = path.join(TEST_ROOT, `global-${Date.now()}`);
    const previousHome = process.env.PI_AGENT_HOME;
    const previousConfig = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_AGENT_HOME = dir;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      if (mode !== 'default' && mode !== 'project-only') {
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, 'settings.json'),
          JSON.stringify({
            'pi-memory': {
              dreaming: { model: approvedModel, toolEvidenceTools: ['approved-tool'] },
            },
          }),
        );
      }
      if (projectSettings) {
        mkdirSync(path.join(dir, '.pi'), { recursive: true });
        writeFileSync(
          path.join(dir, '.pi', 'settings.json'),
          JSON.stringify({
            'pi-memory': {
              dreaming: {
                minHoursSinceLastRun: 12,
                ...(mode === 'omitted-model'
                  ? {}
                  : { model: projectModel, toolEvidenceTools: ['project-tool'] }),
              },
            },
          }),
        );
      }
      const eventHandlers: Record<
        string,
        Array<(event: unknown, ctx: unknown) => Promise<void>>
      > = {};
      const pi = {
        on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => {
          eventHandlers[event] ??= [];
          eventHandlers[event].push(handler);
        },
        registerMcpServer: vi.fn(),
        registerTool: vi.fn(),
        registerCommand: vi.fn(),
        appendEntry: vi.fn(),
      };
      const ctx = {
        cwd: dir,
        isProjectTrusted: () => true,
        sessionManager: {
          getSessionDir: () => path.join(dir, 'sessions'),
          getBranch: () => [],
          getEntries: () => [],
          getSessionId: () => 'test-session',
        },
        ui: { notify: vi.fn(), setStatus: vi.fn() },
        modelRegistry: { find: () => null, getApiKeyAndHeaders: async () => ({ ok: false }) },
      };

      memoryExtension(pi as never);
      for (const handler of eventHandlers.session_start ?? []) await handler({}, ctx);

      expect(runDreamMock).toHaveBeenCalledWith({
        includeGlobalSessions: true,
        ...(projectSettings
          ? {
              dreaming: {
                ...(mode === 'omitted-model' ? {} : { model: projectModel }),
                minHoursSinceLastRun: 12,
              },
            }
          : {}),
        ...(mode !== 'default' && mode !== 'project-only'
          ? {
              toolEvidenceApproval: { model: approvedModel, toolNames: ['approved-tool'] },
              evidenceMemoryLimits: { memoryCharLimit: 2200, userCharLimit: 1375 },
              reloadToolEvidenceApproval: expect.any(Function),
            }
          : {}),
        signal: expect.any(AbortSignal),
        memoryDir: path.join(dir, 'memories'),
        modelRegistry: ctx.modelRegistry,
        sessionDir: path.join(dir, 'sessions'),
      });
      if (mode === 'same-model') {
        const reload = runDreamMock.mock.lastCall?.[0]?.reloadToolEvidenceApproval;
        await expect(reload()).resolves.toEqual({
          model: approvedModel,
          toolNames: ['approved-tool'],
        });
        writeFileSync(
          path.join(dir, 'settings.json'),
          JSON.stringify({ 'pi-memory': { dreaming: { enabled: false } } }),
        );
        await expect(reload()).resolves.toBeUndefined();
      }
    } finally {
      if (previousHome === undefined) delete process.env.PI_AGENT_HOME;
      else process.env.PI_AGENT_HOME = previousHome;
      if (previousConfig === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousConfig;
    }
  });
});
