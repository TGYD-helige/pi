import { existsSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDream } from '../dream.js';
import { readDreamingState, writeDreamingState } from '../dreaming-state.js';
import { registerFeature } from '../roam.js';

const { runConsolidationMock, metadata, openFile, readDirectory } = vi.hoisted(() => ({
  runConsolidationMock: vi.fn(),
  metadata: vi.fn(),
  openFile: vi.fn(),
  readDirectory: vi.fn(),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  metadata.mockImplementation(actual.stat);
  openFile.mockImplementation(actual.open);
  readDirectory.mockImplementation(actual.opendir);
  return { ...actual, stat: metadata, open: openFile, opendir: readDirectory };
});

vi.mock('../consolidation.js', () => ({
  runConsolidation: runConsolidationMock,
}));

describe('runDream', () => {
  let home: string;
  let sessionDir: string;
  let session: SessionManager;
  let originalAgentDir: string | undefined;

  beforeEach(async () => {
    readDirectory.mockClear();
    metadata.mockClear();
    openFile.mockClear();
    originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    home = await mkdtemp(path.join(tmpdir(), 'pi-memory-dream-test-'));
    process.env.PI_CODING_AGENT_DIR = path.join(home, 'pi-agent');
    sessionDir = path.join(home, 'sessions');
    session = SessionManager.create(home, sessionDir, { id: 'dream-test' });
    appendTurn(session, 1);
    runConsolidationMock.mockReset().mockResolvedValue(true);
  });

  afterEach(() => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('rechecks the latest Roam history when inputs overlap the initial empty scan', async () => {
    await mkdir(path.join(home, 'pi-agent'), { recursive: true });
    const settings = {
      'pi-memory': {
        dreaming: { enabled: true, minTurnsSinceLastRun: 1, minHoursSinceLastRun: 0 },
      },
    };
    await writeFile(path.join(home, 'pi-agent/settings.json'), JSON.stringify(settings));
    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
    let history!: (messages: unknown[], model: unknown) => Promise<void>;
    registerFeature({
      listen: handlers.set.bind(handlers),
      sessionId: 'room',
      onHistory: (listener: typeof history) => {
        history = listener;
      },
      command: vi.fn(),
      tool: vi.fn(),
      appendEntry: vi.fn(),
    } as never);
    const registry = modelRegistry();
    const ctx = {
      cwd: home,
      modelRegistry: registry,
      sessionManager: { getSessionId: () => 'room', getEntries: () => [], getBranch: () => [] },
      ui: { setStatus: vi.fn(), notify: vi.fn() },
    };
    const turn = (content: string) => [
      { role: 'user', content, timestamp: 1 },
      { role: 'assistant', content: 'answer', timestamp: 2 },
    ];
    const model = { provider: 'test', id: 'demo' };
    vi.stubEnv('PI_AGENT_HOME', home);
    try {
      await handlers.get('session_start')!({}, ctx);
      const captured = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(captured);
      const scan = history([], model);
      history(turn('older'), model);
      history(turn('latest'), model);
      clock.mockReturnValue(captured + 2);
      await scan;
      const checkpoint = path.join(home, 'roam', 'pi-memory', 'room');
      expect(await readDreamingState(checkpoint)).toMatchObject({
        lastSessionCount: 1,
        lastConsolidatedAt: new Date(captured).toISOString(),
      });
      expect(runConsolidationMock).toHaveBeenCalledTimes(1);
      expect(runConsolidationMock.mock.calls[0]![0].turns[0].userMessage).toBe('latest');
      expect(registry.find).toHaveBeenCalledTimes(2);

      // This reply finished after the queued snapshot but before its scan began.
      await history(
        [
          ...turn('latest'),
          { role: 'user', content: 'next', timestamp: captured },
          { role: 'assistant', content: 'reply', timestamp: captured + 1 },
        ],
        model,
      );
      expect(runConsolidationMock).toHaveBeenCalledTimes(2);
      expect(runConsolidationMock.mock.calls[1]![0].turns).toMatchObject([{ userMessage: 'next' }]);
    } finally {
      await handlers.get('session_shutdown')!({}, ctx);
      vi.unstubAllEnvs();
      await vi.waitFor(() => expect(existsSync(path.join(home, 'memories.lock'))).toBe(false));
    }
  });

  it('shares the CLI scan checkpoint across Roam sessions without skipping their own history', async () => {
    const options = {
      memoryDir: path.join(home, 'memories'),
      sessionDir,
      modelRegistry: modelRegistry(),
      dreaming: { minTurnsSinceLastRun: 1 },
    };
    const recent = {
      id: '1',
      sessionId: 'second',
      conversationId: 'second',
      userMessage: 'question',
      assistantMessage: 'answer',
      model: { provider: 'test', model: 'demo' },
      createdAt: new Date().toISOString(),
    };
    expect(
      await runDream({ ...options, stateDir: path.join(home, 'first'), recentTurns: [] }),
    ).toBe(true);
    readDirectory.mockClear();
    expect(
      await runDream({ ...options, stateDir: path.join(home, 'second'), recentTurns: [recent] }),
    ).toBe(true);
    expect(runConsolidationMock.mock.calls[1]![0].turns).toEqual([recent]);
    expect(readDirectory).not.toHaveBeenCalled();
  });

  it.each(['CLI', 'Roam'])('isolates a malformed %s checkpoint until repaired', async (bad) => {
    const memoryDir = path.join(home, 'memories');
    const stateDir = path.join(home, 'room');
    const broken = bad === 'CLI' ? memoryDir : stateDir;
    await mkdir(broken);
    const file = path.join(broken, 'dreaming-state.json');
    await writeFile(file, '{broken');
    const options = {
      memoryDir,
      stateDir,
      sessionDir,
      modelRegistry: modelRegistry(),
      dreaming: { minTurnsSinceLastRun: 1 },
      recentTurns: [roamTurn()],
    };
    expect(await runDream(options)).toBe(true);
    expect(runConsolidationMock.mock.calls[0]![0].turns).toMatchObject([
      { sessionId: bad === 'CLI' ? 'roam' : 'dream-test' },
    ]);
    expect(await readFile(file, 'utf8')).toBe('{broken');
    await writeDreamingState({ lastConsolidatedAt: null, lastSessionCount: 0 }, broken);
    expect(await runDream(options)).toBe(true);
    expect(runConsolidationMock.mock.calls[1]![0].turns).toMatchObject([
      { sessionId: bad === 'CLI' ? 'dream-test' : 'roam' },
    ]);
  });

  it('recovers a mixed pass after a failed Roam checkpoint write without replaying memory edits', async () => {
    const stateDir = path.join(home, 'room');
    const options = {
      memoryDir: path.join(home, 'memories'),
      stateDir,
      sessionDir,
      modelRegistry: modelRegistry(),
      dreaming: { minTurnsSinceLastRun: 1, minHoursSinceLastRun: 0 },
      recentTurns: [roamTurn()],
      historyCapturedAt: Date.now(),
    };
    runConsolidationMock.mockImplementationOnce(async () => {
      await writeFile(stateDir, 'temporarily unavailable');
      return true;
    });
    await expect(runDream(options)).rejects.toThrow();
    expect(runConsolidationMock.mock.calls[0]![0].turns).toHaveLength(2);
    const next = Date.now() + 1000;
    vi.spyOn(Date, 'now').mockReturnValue(next);
    appendTurn(session, 2, next);
    await utimes(session.getSessionFile()!, new Date(next), new Date(next));
    const { memoryDir, dreaming } = options;
    expect(
      await runDream({ memoryDir, modelRegistry: options.modelRegistry, dreaming, sessionDir }),
    ).toBe(true);
    expect(runConsolidationMock.mock.calls[1]![0].turns).toMatchObject([
      { userMessage: 'Remember preference 2' },
    ]);

    rmSync(stateDir);
    expect(await runDream(options)).toBe(false);
    expect(runConsolidationMock).toHaveBeenCalledTimes(2);
    expect(await readDreamingState(memoryDir)).toEqual({
      lastConsolidatedAt: new Date(next).toISOString(),
      lastSessionCount: 1,
    });
    expect(await readDreamingState(stateDir)).toEqual({
      lastConsolidatedAt: new Date(options.historyCapturedAt).toISOString(),
      lastSessionCount: 1,
    });
  });

  it('keeps Roam-only history eligible when failed mixed writes reach capacity', async () => {
    const memoryDir = path.join(home, 'memories');
    await writeDreamingState(
      {
        lastConsolidatedAt: null,
        lastSessionCount: 0,
        pendingRoam: Object.fromEntries(
          Array.from({ length: 32 }, (_, index) => [
            index.toString().padStart(64, '0'),
            { lastConsolidatedAt: new Date().toISOString(), lastSessionCount: 1 },
          ]),
        ),
      },
      memoryDir,
    );
    expect(
      await runDream({
        memoryDir,
        stateDir: path.join(home, 'room'),
        modelRegistry: modelRegistry(),
        recentTurns: [roamTurn()],
        dreaming: { minTurnsSinceLastRun: 1 },
      }),
    ).toBe(true);
    expect(runConsolidationMock.mock.calls[0]![0].turns).toMatchObject([{ sessionId: 'roam' }]);
  });

  it('advances eligible Roam history alone when receipts are full and CLI has one turn', async () => {
    const memoryDir = path.join(home, 'memories');
    const stateDir = path.join(home, 'room');
    const state = {
      lastConsolidatedAt: null,
      lastSessionCount: 0,
      pendingRoam: Object.fromEntries(
        Array.from({ length: 32 }, (_, i) => [
          i.toString().padStart(64, '0'),
          { lastConsolidatedAt: new Date().toISOString(), lastSessionCount: 1 },
        ]),
      ),
    };
    await writeDreamingState(state, memoryDir);
    const options = {
      memoryDir,
      stateDir,
      sessionDir,
      modelRegistry: modelRegistry(),
      recentTurns: Array.from({ length: 5 }, () => roamTurn()),
      dreaming: { minHoursSinceLastRun: 0, minTurnsSinceLastRun: 5 },
    };
    expect(await runDream(options)).toBe(true);
    expect(
      runConsolidationMock.mock.calls[0]![0].turns.map((t: { sessionId: string }) => t.sessionId),
    ).toEqual(Array(5).fill('roam'));
    expect(await readDreamingState(memoryDir)).toEqual(state);
    expect((await readDreamingState(stateDir)).lastSessionCount).toBe(5);
    expect(await runDream(options)).toBe(false);
  });

  it('keeps scheduled work separate from an independently due CLI batch', async () => {
    const memoryDir = path.join(home, 'memories');
    const stateDir = path.join(home, 'room');
    const scheduled = ['pi-task-scheduler'];
    const policyForInputs = vi.fn(() => vi.fn());
    const options = {
      memoryDir,
      stateDir,
      sessionDir,
      modelRegistry: modelRegistry(),
      recentTurns: [roamTurn()],
      dreaming: { minTurnsSinceLastRun: 1, minHoursSinceLastRun: 0 },
      policyForInputs,
      historyPlugins: () => scheduled,
    };
    runConsolidationMock.mockRejectedValueOnce(new Error('denied'));
    await expect(runDream({ ...options, inputPlugins: scheduled })).rejects.toThrow('denied');
    expect(runConsolidationMock.mock.calls[0]![0].turns).toMatchObject([{ sessionId: 'roam' }]);
    expect(policyForInputs).toHaveBeenLastCalledWith(scheduled);
    expect(await runDream(options)).toBe(true);
    expect(runConsolidationMock.mock.calls[1]![0].turns).toMatchObject([
      { sessionId: 'dream-test' },
    ]);
    expect(policyForInputs).toHaveBeenLastCalledWith([]);
    expect((await readDreamingState(memoryDir)).lastSessionCount).toBe(1);
    expect((await readDreamingState(stateDir)).lastConsolidatedAt).toBeNull();
    expect(await runDream(options)).toBe(true);
    expect(policyForInputs).toHaveBeenLastCalledWith(scheduled);
  });

  it('includes machine CLI history alongside the active Roam conversation', async () => {
    const recent = roamTurn();
    expect(
      await runDream({
        memoryDir: path.join(home, 'memories'),
        modelRegistry: modelRegistry(),
        sessionDir,
        recentTurns: [recent],
        dreaming: { minTurnsSinceLastRun: 2 },
      }),
    ).toBe(true);
    expect(
      runConsolidationMock.mock.calls[0]![0].turns.map((t: typeof recent) => t.sessionId),
    ).toEqual(['dream-test', 'roam']);
  });

  it.each([
    'dangling link',
    'disappeared file',
  ])('continues valid history past a %s', async (kind) => {
    const memoryDir = path.join(home, 'memories');
    if (kind === 'dangling link')
      await symlink(path.join(home, 'missing.jsonl'), path.join(sessionDir, 'dangling.jsonl'));
    else {
      const other = SessionManager.create(home, sessionDir, { id: 'other-history' });
      appendTurn(other, 2);
      openFile.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' }));
    }
    await expect(
      runDream({
        memoryDir,
        modelRegistry: modelRegistry(),
        sessionDir,
        dreaming: { minTurnsSinceLastRun: 1 },
      }),
    ).resolves.toBe(true);
    expect(runConsolidationMock.mock.calls[0]![0].turns).toHaveLength(1);
  });

  it.each([
    'directory',
    'metadata',
    'open',
    'read',
  ])('preserves the scan checkpoint on a partial history %s failure', async (phase) => {
    const memoryDir = path.join(home, 'memories');
    const previous = { lastConsolidatedAt: null, lastSessionCount: 0 };
    await writeDreamingState(previous, memoryDir);
    const other = SessionManager.create(home, sessionDir, { id: 'unreadable-history' });
    appendTurn(other, 2);
    const failure = Object.assign(new Error('secret file path'), {
      code: 'EACCES',
    });
    if (phase === 'directory') readDirectory.mockRejectedValueOnce(failure);
    else if (phase === 'metadata') metadata.mockRejectedValueOnce(failure);
    else if (phase === 'open') openFile.mockRejectedValueOnce(failure);
    else {
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      openFile.mockImplementationOnce(async (file: string, flags: string) => {
        const handle = await actual.open(file, flags);
        vi.spyOn(handle, 'read').mockRejectedValueOnce(failure);
        return handle;
      });
    }
    const options = {
      memoryDir,
      modelRegistry: modelRegistry(),
      sessionDir,
      dreaming: { minTurnsSinceLastRun: 1 },
    };
    await expect(runDream(options)).rejects.toThrow(/history/);
    expect(await readDreamingState(memoryDir)).toEqual(previous);
    expect(runConsolidationMock).not.toHaveBeenCalled();
    await expect(runDream(options)).resolves.toBe(true);
    expect(runConsolidationMock.mock.calls[0]![0].turns).toHaveLength(2);
  });

  it.each([
    'header JSON',
    'header type',
    'body JSON',
    'entry shape',
    'unknown entry type',
    'duplicate id',
    'invalid parent',
    'invalid timestamp',
    'missing message role',
    'invalid message content',
    'invalid text block',
    'mixed fork entries',
  ])('preserves the checkpoint for corrupted %s and rescans repaired history', async (kind) => {
    const memoryDir = path.join(home, 'memories');
    const previous = { lastConsolidatedAt: null, lastSessionCount: 0 };
    await writeDreamingState(previous, memoryDir);
    const other = SessionManager.create(home, sessionDir, { id: 'corrupt-history' });
    appendTurn(other, 2);
    const file = other.getSessionFile()!;
    const original = await readFile(file, 'utf8');
    const lines = original.split('\n');
    if (kind === 'header JSON') lines[0] = '{broken header';
    else if (kind === 'header type')
      lines[0] = JSON.stringify({ type: 'invalid', id: 'corrupt-history' });
    else if (kind === 'body JSON') lines[1] = '{broken body';
    else {
      const last = JSON.parse(lines.filter(Boolean).at(-1)!);
      const bad = { ...last, id: 'invalid-id', parentId: last.id };
      if (kind === 'entry shape') lines.push(JSON.stringify({ type: 'invalid' }));
      else {
        if (kind === 'unknown entry type') bad.type = 'invalid';
        if (kind === 'duplicate id') bad.id = last.id;
        if (kind === 'invalid parent') bad.parentId = 42;
        if (kind === 'invalid timestamp') bad.timestamp = 'not-a-date';
        if (kind === 'missing message role') {
          bad.type = 'message';
          bad.parentId = null;
          bad.message = {};
        }
        if (kind === 'invalid message content') {
          bad.type = 'message';
          bad.parentId = null;
          bad.message = { role: 'assistant', content: 42 };
        }
        if (kind === 'invalid text block') {
          bad.type = 'message';
          bad.parentId = null;
          bad.message = { role: 'user', content: [{ type: 'text', text: 42 }] };
        }
        if (kind === 'mixed fork entries') {
          lines[0] = JSON.stringify({ ...JSON.parse(lines[0]!), parentSession: 'legacy-source' });
          delete bad.id;
          delete bad.parentId;
        }
        lines.push(JSON.stringify(bad));
      }
    }
    await writeFile(file, lines.join('\n'));
    const options = {
      memoryDir,
      modelRegistry: modelRegistry(),
      sessionDir,
      dreaming: { minTurnsSinceLastRun: 1 },
    };
    await expect(runDream(options)).rejects.toThrow(/history/);
    expect(await readDreamingState(memoryDir)).toEqual(previous);
    expect(runConsolidationMock).not.toHaveBeenCalled();
    await writeFile(file, original);
    const earlier = new Date(Date.now() - 60_000);
    await utimes(file, earlier, earlier);
    await expect(runDream(options)).resolves.toBe(true);
    expect(runConsolidationMock.mock.calls[0]![0].turns).toHaveLength(2);
  });

  it('rejects corrupt non-leaf cycles inside a retained tail and rescans repaired history', async () => {
    session.appendCustomEntry('padding', { text: 'x'.repeat(400_000) });
    for (let index = 2; index <= 7; index++) appendTurn(session, index);
    const file = session.getSessionFile()!;
    const original = await readFile(file, 'utf8');
    const last = JSON.parse(original.trim().split('\n').at(-1)!);
    const base = { type: 'custom', customType: 'probe', timestamp: new Date().toISOString() };
    await writeFile(
      file,
      original +
        [
          { ...base, id: 'cycle-a', parentId: 'cycle-b' },
          { ...base, id: 'cycle-b', parentId: 'cycle-a' },
          { ...base, id: 'valid-leaf', parentId: last.id },
        ]
          .map((entry) => JSON.stringify(entry))
          .join('\n'),
    );
    const memoryDir = path.join(home, 'memories');
    const previous = { lastConsolidatedAt: null, lastSessionCount: 0 };
    await writeDreamingState(previous, memoryDir);
    const options = {
      memoryDir,
      modelRegistry: modelRegistry(),
      sessionDir,
      dreaming: { minTurnsSinceLastRun: 1 },
    };
    await expect(runDream(options)).rejects.toThrow(/history/);
    expect(await readDreamingState(memoryDir)).toEqual(previous);
    expect(runConsolidationMock).not.toHaveBeenCalled();
    await writeFile(file, original);
    await expect(runDream(options)).resolves.toBe(true);
    expect(runConsolidationMock.mock.calls[0]![0].turns).toHaveLength(5);
  });

  it('validates legacy entries after their ids and parents are migrated', async () => {
    const file = session.getSessionFile()!;
    const entries = (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    entries[0].version = 1;
    for (const entry of entries.slice(1)) {
      delete entry.id;
      delete entry.parentId;
    }
    await writeFile(file, entries.map((entry) => JSON.stringify(entry)).join('\n'));
    await expect(
      runDream({
        memoryDir: path.join(home, 'memories'),
        modelRegistry: modelRegistry(),
        sessionDir,
        dreaming: { minTurnsSinceLastRun: 1 },
      }),
    ).resolves.toBe(true);
    expect(runConsolidationMock.mock.calls[0]![0].turns).toHaveLength(1);
  });

  it.each([
    'fresh',
    'continued',
    'large',
    'outside-window',
  ])('scans the actual runtime fork of a legacy session (%s)', async (kind) => {
    const continued = kind !== 'fresh';
    const source = SessionManager.create(home, sessionDir, { id: 'legacy-source' });
    appendTurn(source, 2);
    const sourceFile = source.getSessionFile()!;
    const entries = (await readFile(sourceFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    entries[0].version = 1;
    if (kind === 'large')
      entries.at(-1)!.message.content = [{ type: 'text', text: 'legacy'.repeat(60_000) }];
    if (kind === 'outside-window')
      entries.at(-1)!.message.content = [{ type: 'text', text: 'legacy'.repeat(1_500_000) }];
    for (const entry of entries.slice(1)) {
      delete entry.id;
      delete entry.parentId;
    }
    await writeFile(sourceFile, entries.map((entry) => JSON.stringify(entry)).join('\n'));
    const fork = SessionManager.forkFrom(sourceFile, home, sessionDir);
    const forkFile = fork.getSessionFile()!;
    const forkEntries = (await readFile(forkFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(forkEntries[0]).toMatchObject({ version: 3, parentSession: sourceFile });
    expect(forkEntries[1]).not.toHaveProperty('id');
    if (continued) appendTurn(fork, 3);
    const before = await readFile(forkFile, 'utf8');
    await expect(
      runDream({
        memoryDir: path.join(home, 'memories'),
        modelRegistry: modelRegistry(),
        sessionDir,
        dreaming: { minTurnsSinceLastRun: 1 },
      }),
    ).resolves.toBe(true);
    expect(runConsolidationMock.mock.calls[0]![0].turns).toHaveLength(
      kind === 'outside-window' ? 2 : continued ? 4 : 3,
    );
    expect(await readFile(forkFile, 'utf8')).toBe(before);
  });

  it('preserves the checkpoint and surfaces failed consolidation', async () => {
    const failure = new Error('consolidation failed');
    runConsolidationMock.mockRejectedValueOnce(failure);
    const memoryDir = path.join(home, 'memories');
    await expect(
      runDream({
        memoryDir,
        modelRegistry: modelRegistry(),
        sessionDir,
        dreaming: { minTurnsSinceLastRun: 1, minHoursSinceLastRun: 0 },
      }),
    ).rejects.toBe(failure);
    expect((await readDreamingState(memoryDir)).lastConsolidatedAt).toBeNull();
  });

  it('skips history discovery when the consolidation model is unavailable', async () => {
    const registry = modelRegistry();
    registry.find.mockReturnValue(undefined as never);

    await expect(
      runDream({ memoryDir: path.join(home, 'memories'), modelRegistry: registry, sessionDir }),
    ).resolves.toBe(false);
    expect(metadata).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    expect(runConsolidationMock).not.toHaveBeenCalled();
  });

  it('skips history when the model exists but credentials are unavailable', async () => {
    const registry = modelRegistry();
    registry.getApiKeyAndHeaders.mockResolvedValue({ ok: false, apiKey: '' });
    await expect(
      runDream({ memoryDir: path.join(home, 'memories'), modelRegistry: registry, sessionDir }),
    ).resolves.toBe(false);
    expect(metadata).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    expect(runConsolidationMock).not.toHaveBeenCalled();
  });

  it('continues unprocessed history in bounded batches instead of skipping older files', async () => {
    const base = Date.now();
    for (let i = 0; i < 35; i++) {
      const recent = SessionManager.create(home, sessionDir, { id: `window-${i}` });
      appendTurn(recent, i);
      await utimes(recent.getSessionFile()!, new Date(base + i + 1000), new Date(base + i + 1000));
    }
    await expect(
      runDream({
        dreaming: { minTurnsSinceLastRun: 1 },
        memoryDir: path.join(home, 'memories'),
        modelRegistry: modelRegistry(),
        sessionDir,
      }),
    ).resolves.toBe(true);
    expect(openFile).toHaveBeenCalledTimes(32);
    const turns = runConsolidationMock.mock.calls[0]![0].turns;
    expect(turns).toHaveLength(32);
    const progress = await readDreamingState(path.join(home, 'memories'));
    expect(progress.lastConsolidatedAt).toBeNull();
    await expect(
      runDream({
        dreaming: { minTurnsSinceLastRun: 1 },
        memoryDir: path.join(home, 'memories'),
        modelRegistry: modelRegistry(),
        sessionDir,
      }),
    ).resolves.toBe(true);
    expect(openFile).toHaveBeenCalledTimes(36);
    expect(runConsolidationMock.mock.calls[1]![0].turns).toHaveLength(4);
    const all = runConsolidationMock.mock.calls.flatMap(([options]) =>
      options.turns.map((turn: { sessionId: string }) => turn.sessionId),
    );
    expect(new Set(all).size).toBe(36);
    expect(
      (await readDreamingState(path.join(home, 'memories'))).lastConsolidatedAt,
    ).not.toBeNull();
  });

  it('reads a bounded tail and follows the active branch after a large old entry', async () => {
    session.appendMessage({ role: 'user', content: 'x'.repeat(400_000), timestamp: Date.now() });
    appendTurn(session, 2);
    const branchPoint = session.getLeafId()!;
    appendTurn(session, 3);
    session.branch(branchPoint);
    appendTurn(session, 4);
    const bytes: number[] = [];
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    openFile.mockImplementationOnce(async (file: string, flags: string) => {
      const handle = await actual.open(file, flags);
      const read = vi.spyOn(handle, 'read');
      const close = handle.close.bind(handle);
      handle.close = async () => {
        for (const call of read.mock.calls) {
          const args: readonly unknown[] = call;
          bytes.push(Number(args[2]));
        }
        await close();
      };
      return handle;
    });
    await expect(
      runDream({
        dreaming: { minTurnsSinceLastRun: 1 },
        memoryDir: path.join(home, 'memories'),
        modelRegistry: modelRegistry(),
        sessionDir,
      }),
    ).resolves.toBe(true);
    expect(bytes.slice(0, 2)).toEqual([256 * 1024, 64 * 1024]);
    expect(bytes).toHaveLength(3);
    expect(Math.max(...bytes)).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(
      runConsolidationMock.mock.calls[0]![0].turns.map(
        (turn: { userMessage: string }) => turn.userMessage,
      ),
    ).toEqual(['Remember preference 1', 'Remember preference 2', 'Remember preference 4']);
  });

  it('does not start a header read after a cancelled tail read eventually settles', async () => {
    session.appendMessage({ role: 'user', content: 'x'.repeat(400_000), timestamp: Date.now() });
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let finish!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let reads = 0;
    openFile.mockImplementationOnce(async (file: string, flags: string) => {
      const handle = await actual.open(file, flags);
      const read = vi.spyOn(handle, 'read');
      read.mockImplementationOnce(async () => {
        markStarted();
        await blocked;
        return { bytesRead: 0, buffer: Buffer.alloc(0) };
      });
      const close = handle.close.bind(handle);
      handle.close = async () => {
        reads = read.mock.calls.length;
        await close();
      };
      return handle;
    });
    const controller = new AbortController();
    const memoryDir = path.join(home, 'memories');
    const pending = runDream({
      dreaming: { minTurnsSinceLastRun: 1 },
      memoryDir,
      modelRegistry: modelRegistry(),
      sessionDir,
      signal: controller.signal,
    });
    await started;
    controller.abort();
    await expect(pending).resolves.toBe(false);
    finish();
    await vi.waitFor(() => expect(existsSync(`${memoryDir}.lock`)).toBe(false));
    expect(reads).toBe(1);
    expect(runConsolidationMock).not.toHaveBeenCalled();
  });

  it.each([
    'caller',
    'deadline',
  ])('ends the %s wait but holds the lock until stalled metadata settles', async (kind) => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const result = await actual.stat(session.getSessionFile()!);
    let finish!: (value: typeof result) => void;
    metadata.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const controller = new AbortController();
    if (kind === 'deadline')
      vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
    const options = {
      dreaming: { minTurnsSinceLastRun: 1 },
      memoryDir: path.join(home, 'memories'),
      modelRegistry: modelRegistry(),
      sessionDir,
    };
    const pending = runDream({
      ...options,
      ...(kind === 'caller' ? { signal: controller.signal } : {}),
    });
    await vi.waitFor(() => expect(metadata).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(pending).resolves.toBe(false);
    await expect(runDream(options)).resolves.toBe(false);
    expect(metadata).toHaveBeenCalledTimes(1);
    expect(openFile).not.toHaveBeenCalled();
    finish(result);
    await vi.waitFor(() => expect(existsSync(`${options.memoryDir}.lock`)).toBe(false));
    expect(openFile).not.toHaveBeenCalled();
    await expect(runDream(options)).resolves.toBe(true);
  });

  it('reads default Pi sessions across project directories', async () => {
    const projectA = SessionManager.create(path.join(home, 'project-a'), undefined, {
      id: 'project-a',
    });
    const projectB = SessionManager.create(path.join(home, 'project-b'), undefined, {
      id: 'project-b',
    });
    appendTurn(projectA, 1);
    appendTurn(projectB, 2);

    await expect(
      runDream({
        dreaming: { minHoursSinceLastRun: 0, minTurnsSinceLastRun: 2 },
        includeGlobalSessions: true,
        memoryDir: path.join(home, 'global-memories'),
        modelRegistry: modelRegistry(),
        sessionDir: projectA.getSessionDir(),
      }),
    ).resolves.toBe(true);

    expect(runConsolidationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        turns: expect.arrayContaining([
          expect.objectContaining({ sessionId: 'project-a' }),
          expect.objectContaining({ sessionId: 'project-b' }),
        ]),
      }),
    );
  });

  it('discovers symlink project directories in the global session root', async () => {
    const root = path.join(home, 'pi-agent', 'sessions');
    await mkdir(root, { recursive: true });
    await symlink(sessionDir, path.join(root, 'linked-project'), 'dir');
    await expect(
      runDream({
        dreaming: { minTurnsSinceLastRun: 1 },
        includeGlobalSessions: true,
        memoryDir: path.join(home, 'memories'),
        modelRegistry: modelRegistry(),
      }),
    ).resolves.toBe(true);
    expect(runConsolidationMock.mock.calls[0]![0].turns[0].sessionId).toBe('dream-test');
  });

  it('keeps a custom memory store scoped to its current session directory', async () => {
    const otherProject = SessionManager.create(path.join(home, 'other-project'), undefined, {
      id: 'other-project',
    });
    appendTurn(otherProject, 2);

    await expect(
      runDream({
        dreaming: { minHoursSinceLastRun: 0, minTurnsSinceLastRun: 1 },
        memoryDir: path.join(home, 'isolated-memories'),
        modelRegistry: modelRegistry(),
        sessionDir,
      }),
    ).resolves.toBe(true);

    expect(runConsolidationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        turns: [expect.objectContaining({ sessionId: 'dream-test' })],
      }),
    );
  });

  it('reads Pi sessions, runs once, and skips while the time gate is closed', async () => {
    const options = {
      dreaming: { minHoursSinceLastRun: 24, minTurnsSinceLastRun: 1 },
      memoryDir: path.join(home, 'memories'),
      modelRegistry: modelRegistry(),
      sessionDir,
    };

    await expect(runDream(options)).resolves.toBe(true);
    await expect(runDream(options)).resolves.toBe(false);

    expect(runConsolidationMock).toHaveBeenCalledTimes(1);
    expect(runConsolidationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        turns: [
          expect.objectContaining({
            assistantMessage: 'Understood',
            sessionId: 'dream-test',
            userMessage: 'Remember preference 1',
          }),
        ],
      }),
    );
  });

  it('skips while the turns gate is closed', async () => {
    const result = await runDream({
      dreaming: { minHoursSinceLastRun: 0, minTurnsSinceLastRun: 2 },
      memoryDir: path.join(home, 'memories'),
      modelRegistry: modelRegistry(),
      sessionDir,
    });

    expect(result).toBe(false);
    expect(runConsolidationMock).not.toHaveBeenCalled();
  });

  it('defaults to a five-turn gate', async () => {
    const options = {
      memoryDir: path.join(home, 'memories'),
      modelRegistry: modelRegistry(),
      sessionDir,
    };

    for (let index = 2; index <= 4; index++) appendTurn(session, index);
    await expect(runDream(options)).resolves.toBe(false);

    appendTurn(session, 5);
    await expect(runDream(options)).resolves.toBe(true);
  });

  it('defaults to a 24-hour time gate', async () => {
    const memoryDir = path.join(home, 'memories');
    for (let index = 2; index <= 6; index++) appendTurn(session, index, Date.now());

    await writeDreamingState(
      {
        lastConsolidatedAt: new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString(),
        lastSessionCount: 0,
      },
      memoryDir,
    );
    await expect(runDream({ memoryDir, modelRegistry: modelRegistry(), sessionDir })).resolves.toBe(
      false,
    );

    await writeDreamingState(
      {
        lastConsolidatedAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        lastSessionCount: 0,
      },
      memoryDir,
    );
    await expect(runDream({ memoryDir, modelRegistry: modelRegistry(), sessionDir })).resolves.toBe(
      true,
    );
  });

  it('falls back to the active model when the default model has no credentials', async () => {
    const registry = modelRegistry();
    const current = { provider: 'claude-sdk', id: 'claude-opus' };
    registry.find.mockImplementation(((provider: string, id: string) => ({
      provider,
      id,
    })) as never);
    // Real Pi resolves `{ ok: true }` without a key for an unconfigured built-in provider.
    registry.hasConfiguredAuth.mockImplementation(
      (model) => (model as { provider: string }).provider !== 'openai',
    );
    registry.streamSimple.mockImplementation(function (this: unknown) {
      return this;
    });
    await expect(
      runDream({
        memoryDir: path.join(home, 'memories'),
        modelRegistry: registry,
        currentModel: current,
        sessionDir,
        dreaming: { minTurnsSinceLastRun: 1 },
      }),
    ).resolves.toBe(true);
    const consolidation = runConsolidationMock.mock.calls[0]![0];
    expect(consolidation.modelConfig).toEqual({ provider: 'claude-sdk', model: 'claude-opus' });
    expect(consolidation.modelRegistry.find()).toBe(current);
    expect(registry.getApiKeyAndHeaders).toHaveBeenCalledWith(current);
    // The forwarded stream keeps the registry as its receiver.
    expect(consolidation.modelRegistry.streamSimple(current, { messages: [] })).toBe(registry);
  });

  it('keeps the default model when its credentials are configured', async () => {
    const registry = modelRegistry();
    registry.find.mockImplementation(((provider: string, id: string) => ({
      provider,
      id,
    })) as never);
    await runDream({
      memoryDir: path.join(home, 'memories'),
      modelRegistry: registry,
      currentModel: { provider: 'claude-sdk', id: 'claude-opus' },
      sessionDir,
      dreaming: { minTurnsSinceLastRun: 1 },
    });
    expect(runConsolidationMock.mock.calls[0]![0].modelConfig).toEqual({
      provider: 'openai',
      model: 'gpt-4.1-mini',
    });
  });

  it('does not replace a configured model with the active model', async () => {
    const registry = modelRegistry();
    registry.hasConfiguredAuth.mockReturnValue(false);
    registry.getApiKeyAndHeaders.mockResolvedValue({ ok: false, error: 'no key' });
    await expect(
      runDream({
        memoryDir: path.join(home, 'memories'),
        modelRegistry: registry,
        currentModel: { provider: 'claude-sdk', id: 'claude-opus' },
        sessionDir,
        dreaming: { minTurnsSinceLastRun: 1, model: { provider: 'openai', model: 'gpt-5' } },
      }),
    ).resolves.toBe(false);
    expect(registry.getApiKeyAndHeaders).toHaveBeenCalledWith({ id: 'test-model' });
    expect(runConsolidationMock).not.toHaveBeenCalled();
  });

  it('skips a concurrent session while another dream holds the lock', async () => {
    let finish: ((value: boolean) => void) | undefined;
    runConsolidationMock.mockReturnValue(
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
    );
    const options = {
      dreaming: { minHoursSinceLastRun: 0, minTurnsSinceLastRun: 1 },
      memoryDir: path.join(home, 'memories'),
      modelRegistry: modelRegistry(),
      sessionDir,
    };

    const first = runDream(options);
    await vi.waitFor(() => expect(runConsolidationMock).toHaveBeenCalledTimes(1));
    await expect(runDream(options)).resolves.toBe(false);
    finish?.(true);
    await expect(first).resolves.toBe(true);

    expect(runConsolidationMock).toHaveBeenCalledTimes(1);
  });
});

function modelRegistry() {
  return {
    find: vi.fn(() => ({ id: 'test-model' })),
    getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: 'test' }),
    hasConfiguredAuth: vi.fn((_model: unknown) => true),
    streamSimple: vi.fn(),
  };
}

function appendTurn(session: SessionManager, index: number, timestamp = Date.parse('2020-01-01')) {
  session.appendMessage({
    role: 'user',
    content: `Remember preference ${index}`,
    timestamp,
  });
  session.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: 'Understood' }],
    provider: 'test',
    model: 'test-model',
    timestamp,
  } as never);
}

function roamTurn() {
  return {
    id: '1',
    sessionId: 'roam',
    conversationId: 'roam',
    userMessage: 'question',
    assistantMessage: 'answer',
    model: { provider: 'test', model: 'demo' },
    createdAt: new Date().toISOString(),
  };
}
