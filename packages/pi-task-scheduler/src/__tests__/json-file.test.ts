import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readJsonFile, writeJsonFile } from '../json-file.js';
import { JsonScheduledTaskStore } from '../stores.js';

const { renameMock, readMock } = vi.hoisted(() => ({ renameMock: vi.fn(), readMock: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  renameMock.mockImplementation(actual.rename);
  readMock.mockImplementation(actual.readFile);
  return { ...actual, rename: renameMock, readFile: readMock };
});

describe('json-file', () => {
  it('cancels a delete during a stalled read without a late mutation', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pi-task-scheduler-abort-'));
    try {
      const file = path.join(dir, 'tasks.json');
      const rows = '[{"id":"keep"}]';
      await writeFile(file, rows);
      const store = new JsonScheduledTaskStore(file);
      const ctrl = new AbortController();
      let release!: (rows: string) => void;
      const started = new Promise<void>((resolve) => {
        readMock.mockImplementationOnce(
          () =>
            new Promise<string>((done) => {
              release = done;
              resolve();
            }),
        );
      });
      const aborted = vi.fn();
      const edit = store.delete('keep', {}, ctrl.signal).catch(aborted);
      await started;
      ctrl.abort();
      await new Promise((resolve) => setImmediate(resolve));
      const early = aborted.mock.calls.length;
      release(rows);
      await edit;
      await store.delete('absent');
      expect(early).toBe(1);
      expect(aborted).toHaveBeenCalledWith(ctrl.signal.reason);
      expect(await readFile(file, 'utf8')).toBe(rows);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves a recovered backup after the next primary replacement fails', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pi-scheduler-json-recovery-'));
    try {
      const file = path.join(dir, 'tasks.json');
      await writeFile(file, '{broken');
      await writeFile(`${file}.bak`, '[{"id":"last-good"}]');
      expect(await readJsonFile(file, [])).toEqual([{ id: 'last-good' }]);
      renameMock.mockRejectedValueOnce(
        Object.assign(new Error('injected write error'), { code: 'EIO' }),
      );
      await expect(writeJsonFile(file, [{ id: 'new' }])).rejects.toMatchObject({ code: 'EIO' });
      expect(JSON.parse(await readFile(`${file}.bak`, 'utf8'))).toEqual([{ id: 'last-good' }]);
      expect(await readJsonFile(file, [])).toEqual([{ id: 'last-good' }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
