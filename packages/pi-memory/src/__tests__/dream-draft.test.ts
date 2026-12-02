import { constants } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyDreamDraft,
  discardDreamDraft,
  dreamProjectKey,
  readDreamDraft,
  saveDreamDraft,
} from '../dream-draft.js';
import { ENTRY_DELIMITER, MemoryStore } from '../store.js';

describe('Dreaming drafts', () => {
  let dir: string;
  const firstProject = dreamProjectKey('/workspace/first');
  const secondProject = dreamProjectKey('/workspace/second');
  const correction = {
    memory: { before: ['The local branch is old.'], after: ['The local branch is main.'] },
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-memory-draft-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('stores a private proposal separately and preserves a pending draft', async () => {
    await saveDreamDraft(dir, firstProject, correction);
    const first = await readDreamDraft(dir, firstProject);
    expect(first).toMatchObject({ changes: correction, applied: [] });
    expect(await readDreamDraft(dir, secondProject)).toBeUndefined();
    const names = await readdir(dir);
    expect(names).toHaveLength(1);
    if (process.platform !== 'win32') {
      const file = await stat(join(dir, names[0]!));
      expect(file.mode & (constants.S_IRWXG | constants.S_IRWXO)).toBe(0);
    }
    await expect(
      saveDreamDraft(dir, firstProject, {
        memory: { before: correction.memory.before, after: ['A new proposal.'] },
      }),
    ).rejects.toThrow('draft already awaits review');
    expect(await readDreamDraft(dir, firstProject)).toEqual(first);
  });

  it('applies only the reviewed target and clears the draft after all approvals', async () => {
    const store = new MemoryStore({ dir });
    await store.add('memory', correction.memory.before[0]!);
    await store.add('user', 'The user prefers email.');
    await saveDreamDraft(dir, firstProject, {
      ...correction,
      user: { before: ['The user prefers email.'], after: ['The user prefers chat.'] },
    });
    const draft = (await readDreamDraft(dir, firstProject))!;

    expect(await applyDreamDraft(store, secondProject, draft.id, 'memory')).toBe('missing');
    expect(await applyDreamDraft(store, firstProject, draft.id, 'memory')).toBe('applied');
    expect((await store.read('memory')).entries).toEqual(correction.memory.after);
    expect((await store.read('user')).entries).toEqual(['The user prefers email.']);
    expect(await applyDreamDraft(store, firstProject, draft.id, 'memory')).toBe('already_applied');
    expect(await readDreamDraft(dir, firstProject)).toMatchObject({
      id: draft.id,
      applied: ['memory'],
    });
    expect(await applyDreamDraft(store, firstProject, draft.id, 'user')).toBe('applied');
    expect((await store.read('user')).entries).toEqual(['The user prefers chat.']);
    expect(await readDreamDraft(dir, firstProject)).toBeUndefined();
    expect(await applyDreamDraft(store, firstProject, draft.id, 'user')).toBe('missing');
  });

  it('keeps concurrent live edits and requires the current draft ID', async () => {
    const store = new MemoryStore({ dir });
    await store.add('memory', correction.memory.before[0]!);
    await saveDreamDraft(dir, firstProject, correction);
    const first = (await readDreamDraft(dir, firstProject))!;
    const otherWriter = new MemoryStore({ dir });
    await otherWriter.add('memory', 'A note from another session.');

    expect(await applyDreamDraft(store, firstProject, first.id, 'memory')).toBe('conflict');
    expect((await store.read('memory')).entries).toEqual([
      ...correction.memory.before,
      'A note from another session.',
    ]);
    expect(await readDreamDraft(dir, firstProject)).toEqual(first);
    expect(await discardDreamDraft(dir, secondProject, first.id)).toBe(false);
    expect(await discardDreamDraft(dir, firstProject, first.id)).toBe(true);

    await saveDreamDraft(dir, firstProject, correction);
    expect(await readDreamDraft(dir, firstProject)).not.toHaveProperty('id', first.id);
    expect(await discardDreamDraft(dir, firstProject, first.id)).toBe(false);
    expect(await applyDreamDraft(store, firstProject, first.id, 'memory')).toBe('missing');
  });

  it('enforces live store capacity without changing a saved draft', async () => {
    const store = new MemoryStore({ dir, memoryCharLimit: correction.memory.before[0]!.length });
    await store.add('memory', correction.memory.before[0]!);
    const longer = {
      memory: { before: correction.memory.before, after: ['A longer detail about the branch.'] },
    };
    await saveDreamDraft(dir, firstProject, longer);
    const draft = (await readDreamDraft(dir, firstProject))!;
    expect(await applyDreamDraft(store, firstProject, draft.id, 'memory')).toBe('invalid');
    expect(await readDreamDraft(dir, firstProject)).toEqual(draft);
    expect((await store.read('memory')).entries).toEqual(longer.memory.before);
  });

  it('protects the store against unnormalized approval inputs', async () => {
    const store = new MemoryStore({ dir });
    await store.add('memory', correction.memory.before[0]!);
    for (const after of [
      [' padded'],
      [''],
      [`first${ENTRY_DELIMITER}second`],
      ['duplicate', 'duplicate'],
    ]) {
      expect(
        await store.applyDreamChange('memory', { before: correction.memory.before, after }),
      ).toBe('invalid');
    }
    expect((await store.read('memory')).entries).toEqual(correction.memory.before);
  });

  it('publishes nothing when canceled, unchanged, or oversized', async () => {
    await expect(
      saveDreamDraft(dir, firstProject, correction, AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await saveDreamDraft(dir, firstProject, {
      memory: { before: correction.memory.before, after: correction.memory.before },
    });
    await expect(
      saveDreamDraft(dir, firstProject, {
        memory: { before: ['a'.repeat(32 * 1024)], after: ['b'.repeat(32 * 1024)] },
      }),
    ).rejects.toThrow('draft exceeds its size limit');
    expect(await readdir(dir)).toEqual([]);
  });

  it('refuses to review or replace a damaged draft', async () => {
    await saveDreamDraft(dir, firstProject, correction);
    const [name] = await readdir(dir);
    const file = join(dir, name!);
    const original = await readFile(file, 'utf8');
    await writeFile(
      file,
      original.replace('The local branch is main.', 'The branch is elsewhere.'),
    );
    await expect(readDreamDraft(dir, firstProject)).rejects.toThrow(/Read Dreaming draft/);
    await expect(saveDreamDraft(dir, firstProject, correction)).rejects.toThrow(
      /Read Dreaming draft/,
    );
  });
});
