import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dreamProjectKey, readDreamDraft, saveDreamDraft } from '../dream-draft.js';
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

  it('reviews and applies a Dreaming draft only for the active project and exact ID', async () => {
    const dir = path.join(TEST_ROOT, 'dream-draft');
    const projectDir = path.join(dir, 'sessions');
    let sessionDir = projectDir;
    const eventHandlers: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {};
    const commands: Record<string, { handler: (args: string, ctx: unknown) => Promise<void> }> = {};
    const pi = {
      on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => {
        eventHandlers[event] = handler;
      },
      registerTool: vi.fn(),
      registerCommand: (name: string, command: (typeof commands)[string]) => {
        commands[name] = command;
      },
      appendEntry: vi.fn(),
    };
    const ctx = {
      cwd: dir,
      sessionManager: {
        getSessionDir: () => sessionDir,
        getBranch: () => [],
        getEntries: () => [],
        getSessionId: () => 'draft-review-test',
      },
      ui: { notify: vi.fn(), setStatus: vi.fn() },
      modelRegistry: {},
    };
    const store = new MemoryStore({ dir });
    memoryExtension(pi as never, {
      store,
      dreaming: { model: { provider: 'fixture', model: 'dream' }, toolEvidenceTools: ['check'] },
    });
    await eventHandlers.session_start!({}, ctx);
    const command = commands.memory!;

    await command.handler('dream', ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith('No Dreaming draft for this project.', 'info');
    const existing = 'The cache uses the first schema.';
    const proposed = 'The cache uses the second schema.';
    await store.add('memory', existing);
    const projectKey = dreamProjectKey(projectDir);
    await saveDreamDraft(dir, projectKey, { memory: { before: [existing], after: [proposed] } });
    const draft = await readDreamDraft(dir, projectKey);
    expect(draft).toBeDefined();
    const id = draft!.id;

    runDreamMock.mockResolvedValueOnce(true);
    await eventHandlers.session_start!({}, ctx);
    await vi.waitFor(() =>
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        'Dreaming draft ready for review. Run /memory dream.',
        'info',
      ),
    );
    await command.handler('dream', ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining(`${existing}"\nProposed\n"${proposed}`),
      'info',
    );
    await command.handler('dream apply other-draft memory', ctx);
    expect((await store.read('memory')).entries).toEqual([existing]);
    sessionDir = path.join(dir, 'other-project');
    await command.handler(`dream apply ${id} memory`, ctx);
    expect((await store.read('memory')).entries).toEqual([existing]);

    sessionDir = projectDir;
    await command.handler(`dream apply ${id} memory`, ctx);
    expect((await store.read('memory')).entries).toEqual([proposed]);
    expect(await readDreamDraft(dir, projectKey)).toBeUndefined();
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
