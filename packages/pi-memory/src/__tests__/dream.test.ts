import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/compat';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDream } from '../dream.js';
import { dreamProjectKey, readDreamingState, writeDreamingState } from '../dreaming-state.js';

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

vi.mock('../consolidation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../consolidation.js')>()),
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

  it('scans previously skipped evidence after switching projects while the global gate stays closed', async () => {
    const projectA = SessionManager.create(path.join(home, 'project-a'), undefined, {
      id: 'project-a',
    });
    const projectB = SessionManager.create(path.join(home, 'project-b'), undefined, {
      id: 'project-b',
    });
    appendTurn(projectA, 1);
    appendTurn(projectB, 2);
    appendEvidence(projectA);
    appendEvidence(projectB, true);

    const options = {
      dreaming: {
        minHoursSinceLastRun: 24,
        minTurnsSinceLastRun: 2,
        model: { provider: 'test', model: 'test-model' },
        toolEvidenceTools: ['check_runtime'],
      },
      includeGlobalSessions: true,
      evidenceMemoryLimits: { memoryCharLimit: 128, userCharLimit: 64 },
      memoryDir: path.join(home, 'global-memories'),
      modelRegistry: modelRegistry(),
    };
    await expect(runDream({ ...options, sessionDir: projectA.getSessionDir() })).resolves.toBe(
      true,
    );
    const ordinary = runConsolidationMock.mock.calls[0]![0];
    expect(ordinary.turns).toHaveLength(2);
    expect(ordinary.turns.map((turn: { sessionId: string }) => turn.sessionId).sort()).toEqual([
      'project-a',
      'project-b',
    ]);
    expect(ordinary.turns.every((turn: { toolResults?: unknown }) => !turn.toolResults)).toBe(true);
    expect(ordinary.authorizeEvidence).toBeUndefined();
    expect(ordinary.memoryLimits).toBeUndefined();
    const evidenceCall = (index: number, sessionId: string, isError: boolean) => {
      const call = runConsolidationMock.mock.calls[index]![0];
      expect(call.authorizeEvidence).toEqual(expect.any(Function));
      expect(call.memoryLimits).toEqual(options.evidenceMemoryLimits);
      expect(call.turns).toEqual([expect.objectContaining({ sessionId })]);
      expect(call.turns[0].toolResults).toEqual([{ toolName: 'check_runtime', isError }]);
      expect(JSON.stringify(call.turns)).not.toMatch(/Tool (argument|output|detail) fixture/);
    };
    evidenceCall(1, 'project-a', false);
    const firstProjectKey = dreamProjectKey(projectA.getSessionDir());
    const firstProjectProgress = await readDreamingState(options.memoryDir, firstProjectKey);
    expect(firstProjectProgress.lastConsolidatedAt).not.toBeNull();
    const globalProgress = await readDreamingState(options.memoryDir);

    await expect(runDream({ ...options, sessionDir: projectB.getSessionDir() })).resolves.toBe(
      true,
    );
    evidenceCall(2, 'project-b', true);
    const secondProjectKey = dreamProjectKey(projectB.getSessionDir());
    expect(secondProjectKey).not.toBe(firstProjectKey);
    expect(
      (await readDreamingState(options.memoryDir, secondProjectKey)).lastConsolidatedAt,
    ).not.toBeNull();
    expect(await readDreamingState(options.memoryDir, firstProjectKey)).toEqual(
      firstProjectProgress,
    );
    expect(await readDreamingState(options.memoryDir)).toEqual(globalProgress);

    await expect(runDream({ ...options, sessionDir: projectB.getSessionDir() })).resolves.toBe(
      false,
    );
    expect(runConsolidationMock).toHaveBeenCalledTimes(3);
  });

  it('uses only the first recorded outcome of a matching call in its own turn', async () => {
    const options = evidenceOptions(path.join(home, 'memories'), sessionDir);
    const call = (id: string, name = 'check_runtime') =>
      session.appendMessage(
        fauxAssistantMessage(fauxToolCall(name, {}, { id }), { stopReason: 'toolUse' }),
      );
    const result = (toolCallId: string, isError: boolean, toolName = 'check_runtime') =>
      session.appendMessage({
        role: 'toolResult',
        toolCallId,
        toolName,
        isError,
        content: [],
        timestamp: Date.now(),
      });

    call('earlier');
    appendTurn(session, 2);
    call('valid');
    call('unknown-status');
    call('ambiguous');
    call('ambiguous');
    call('other-tool', 'unapproved_tool');
    result('valid', false);
    result('valid', true);
    result('unknown-status', undefined as never);
    result('unknown-status', true);
    result('earlier', true);
    result('orphan', true);
    result('ambiguous', true);
    result('other-tool', true);

    await expect(runDream(options)).resolves.toBe(true);
    expect(runConsolidationMock.mock.calls.at(-1)?.[0].turns).toEqual([
      expect.objectContaining({ toolResults: [{ toolName: 'check_runtime', isError: false }] }),
    ]);
  });

  it('skips evidence discovery when approval is revoked during ordinary consolidation', async () => {
    const options = evidenceOptions(path.join(home, 'memories'), sessionDir);
    appendEvidence(session);
    const refresh = vi.fn().mockResolvedValue({
      model: options.dreaming.model,
      toolNames: ['check_runtime'],
    });
    runConsolidationMock.mockImplementationOnce(async () => {
      refresh.mockResolvedValue(undefined);
      return true;
    });

    await expect(
      runDream({
        ...options,
        dreaming: { ...options.dreaming, minTurnsSinceLastRun: 1 },
        reloadToolEvidenceApproval: refresh,
      }),
    ).resolves.toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(runConsolidationMock).toHaveBeenCalledTimes(1);
    expect(openFile.mock.calls.filter(([file]) => file === session.getSessionFile())).toHaveLength(
      1,
    );
    expect(
      (await readDreamingState(options.memoryDir, dreamProjectKey(sessionDir))).lastConsolidatedAt,
    ).toBeNull();
  });

  it('ignores linked session files when scanning active project evidence', async () => {
    const options = evidenceOptions(path.join(home, 'memories'), sessionDir);
    const other = SessionManager.create(path.join(home, 'other-project'), undefined, {
      id: 'linked-session',
    });
    appendTurn(other, 2);
    appendEvidence(other);
    await symlink(other.getSessionFile()!, path.join(sessionDir, 'linked-session.jsonl'));
    await writeDreamingState(
      { lastConsolidatedAt: new Date().toISOString(), lastSessionCount: 0 },
      options.memoryDir,
    );

    await expect(runDream(options)).resolves.toBe(false);
    expect(runConsolidationMock).not.toHaveBeenCalled();
  });

  it('continues past a full page without approved results when a legacy draft exists', async () => {
    const options = evidenceOptions(path.join(home, 'memories'), sessionDir);
    const projectKey = dreamProjectKey(sessionDir);
    const older = Date.now() - 60_000;
    await writeDreamingState(
      { lastConsolidatedAt: new Date().toISOString(), lastSessionCount: 0 },
      options.memoryDir,
    );
    for (let index = 1; index < 16; index++) {
      const plain = SessionManager.create(home, sessionDir, { id: `without-evidence-${index}` });
      appendTurn(plain, index);
      await utimes(plain.getSessionFile()!, older / 1000, older / 1000);
    }
    await utimes(session.getSessionFile()!, older / 1000, older / 1000);
    const eligible = SessionManager.create(home, sessionDir, { id: 'with-evidence' });
    appendTurn(eligible, 17);
    appendEvidence(eligible);

    await expect(runDream(options)).resolves.toBe(false);
    expect(runConsolidationMock).not.toHaveBeenCalled();
    const savedPage = await readDreamingState(options.memoryDir, projectKey);
    expect(savedPage.scanCursor).toBeDefined();

    const nonce = 'a'.repeat(32);
    const changes = { memory: { before: [], after: ['Keep project notes.'] } };
    const id = createHash('sha256')
      .update(JSON.stringify([projectKey, nonce, changes]))
      .digest('hex')
      .slice(0, 32);
    const legacyDraft = path.join(options.memoryDir, `.dream-draft-${projectKey}.json`);
    const legacyContents = JSON.stringify({ id, nonce, changes, applied: [] });
    await writeFile(legacyDraft, legacyContents);

    await expect(runDream(options)).resolves.toBe(true);
    expect(runConsolidationMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        authorizeEvidence: expect.any(Function),
        turns: [expect.objectContaining({ sessionId: 'with-evidence' })],
      }),
    );
    expect((await readDreamingState(options.memoryDir, projectKey)).scanCursor).toBeUndefined();
    expect(await readFile(legacyDraft, 'utf8')).toBe(legacyContents);
    await expect(runDream(options)).resolves.toBe(false);
    expect(runConsolidationMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    'failure',
    'cancellation',
  ])('keeps eligible evidence available for a retry after %s', async (kind) => {
    const options = evidenceOptions(path.join(home, 'memories'), sessionDir);
    const projectKey = dreamProjectKey(sessionDir);
    await writeDreamingState(
      { lastConsolidatedAt: new Date().toISOString(), lastSessionCount: 0 },
      options.memoryDir,
    );
    appendEvidence(session);
    const previous = await readDreamingState(options.memoryDir, projectKey);
    const controller = new AbortController();
    if (kind === 'cancellation') {
      runConsolidationMock.mockImplementationOnce(async () => {
        controller.abort();
        return true;
      });
    } else {
      runConsolidationMock.mockResolvedValueOnce(false);
    }

    await expect(runDream({ ...options, signal: controller.signal })).resolves.toBe(false);
    expect(await readDreamingState(options.memoryDir, projectKey)).toEqual(previous);
    await expect(runDream(options)).resolves.toBe(true);
    expect(runConsolidationMock.mock.calls.map(([call]) => call.turns[0].id)).toEqual([
      runConsolidationMock.mock.calls[0]![0].turns[0].id,
      runConsolidationMock.mock.calls[0]![0].turns[0].id,
    ]);
    expect(
      (await readDreamingState(options.memoryDir, projectKey)).lastConsolidatedAt,
    ).not.toBeNull();
  });

  it('keeps an uncooperative evidence request single-flight after the deadline', async () => {
    const options = evidenceOptions(path.join(home, 'memories'), sessionDir);
    await writeDreamingState(
      { lastConsolidatedAt: new Date().toISOString(), lastSessionCount: 0 },
      options.memoryDir,
    );
    appendEvidence(session);
    const projectKey = dreamProjectKey(sessionDir);
    const before = await readDreamingState(options.memoryDir, projectKey);
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout;
    const timeoutMock = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => (ms === 120_000 ? deadline.signal : timeout(ms)));
    let finish!: (completed: boolean) => void;
    runConsolidationMock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));

    const run = runDream(options);
    await vi.waitFor(() => expect(runConsolidationMock).toHaveBeenCalledTimes(1));
    deadline.abort();
    await expect(run).resolves.toBe(false);
    expect(runConsolidationMock.mock.calls[0]![0].signal.aborted).toBe(true);
    expect(await readDreamingState(options.memoryDir, projectKey)).toEqual(before);
    await expect(runDream(options)).resolves.toBe(false);
    expect(runConsolidationMock).toHaveBeenCalledTimes(1);

    finish(true);
    await vi.waitFor(() => expect(existsSync(`${options.memoryDir}.lock`)).toBe(false));
    timeoutMock.mockRestore();
    await expect(runDream(options)).resolves.toBe(true);
    expect(runConsolidationMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    'default',
    'approved-active',
    'other-active',
  ])('keeps normal model selection when checking tool evidence permission (%s)', async (selection) => {
    appendEvidence(session);
    const registry = modelRegistry();
    registry.hasConfiguredAuth.mockReturnValue(selection === 'default');
    const provider = selection === 'other-active' ? 'other' : 'approved';
    const expectedModel =
      selection === 'default'
        ? { provider: 'openai', model: 'gpt-4.1-mini' }
        : { provider, model: 'test-model' };
    await expect(
      runDream({
        dreaming: { minTurnsSinceLastRun: 1 },
        memoryDir: path.join(home, 'memories'),
        modelRegistry: registry,
        currentModel: { provider, id: 'test-model' },
        toolEvidenceApproval: {
          model: { provider: 'approved', model: 'test-model' },
          toolNames: ['check_runtime'],
        },
        sessionDir,
      }),
    ).resolves.toBe(true);

    const [{ modelConfig, turns }] = runConsolidationMock.mock.calls[0]!;
    expect(modelConfig).toEqual(expectedModel);
    expect(turns[0].toolResults).toBeUndefined();
    if (selection === 'approved-active') {
      expect(runConsolidationMock).toHaveBeenCalledTimes(2);
      expect(runConsolidationMock.mock.calls[1]![0]).toMatchObject({
        modelConfig: expectedModel,
        authorizeEvidence: expect.any(Function),
        turns: [{ toolResults: [{ toolName: 'check_runtime', isError: false }] }],
      });
    } else {
      expect(runConsolidationMock).toHaveBeenCalledTimes(1);
    }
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

function evidenceOptions(memoryDir: string, sessionDir: string) {
  return {
    dreaming: {
      minHoursSinceLastRun: 24,
      minTurnsSinceLastRun: 2,
      model: { provider: 'test', model: 'test-model' },
      toolEvidenceTools: ['check_runtime'],
    },
    memoryDir,
    modelRegistry: modelRegistry(),
    sessionDir,
  };
}

function appendEvidence(session: SessionManager, isError = false) {
  session.appendMessage(
    fauxAssistantMessage(
      fauxToolCall('check_runtime', { marker: 'Tool argument fixture' }, { id: 'check-runtime' }),
      { stopReason: 'toolUse' },
    ),
  );
  session.appendMessage({
    role: 'toolResult',
    toolName: 'check_runtime',
    toolCallId: 'check-runtime',
    content: [{ type: 'text', text: 'Tool output fixture' }],
    details: { marker: 'Tool detail fixture' },
    isError,
    timestamp: Date.now(),
  });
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
