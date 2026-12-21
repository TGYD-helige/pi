import { realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserUseConfig } from './config.js';
import { type SessionRecord, writeSessionRecord } from './session-client.js';
import { serveBrowserSession } from './session-server.js';

const RECORD_DRAIN_MS = 5_000;

export function createWorkerRecordCallbacks(
  path: string,
  record: SessionRecord,
  writeRecord: typeof writeSessionRecord = writeSessionRecord,
) {
  let ended: 'closed' | 'expired' | 'lost' | 'cleanup-failed' | undefined;
  let recordWrite = Promise.resolve();
  const enqueue = (task: () => Promise<void>) => {
    const next = recordWrite.catch(() => {}).then(task);
    recordWrite = next;
    return next;
  };
  return {
    async onAcquire(browser: NonNullable<SessionRecord['managed']>) {
      await enqueue(async () => {
        // Keep late browser handles in cleanup-failed records without reviving removed records.
        if (ended && ended !== 'cleanup-failed') return;
        record.managed = browser;
        await writeRecord(path, record);
      });
    },
    async onStop(
      reason: 'closed' | 'expired' | 'lost' | 'cleanup-failed',
      cleanup?: SessionRecord['cleanup'],
    ) {
      ended = reason;
      const finalWrite = enqueue(async () => {
        record.ended = reason;
        if (cleanup) record.cleanup = cleanup;
        if (reason === 'closed') await rm(path, { force: true });
        else await writeRecord(path, record);
      });
      // Prevent an unhandled rejection if the bounded wait times out before finalWrite settles.
      finalWrite.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          finalWrite,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error('Timed out waiting for pending session record write.')),
              RECORD_DRAIN_MS,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async markReady(port: number) {
      await enqueue(async () => {
        if (ended) return;
        record.port = port;
        await writeRecord(path, record);
        process.send?.({ ready: true });
      });
    },
    async markStartupFailed() {
      await enqueue(async () => {
        if (ended) return;
        await writeRecord(path, { ...record, ended: 'startup-failed' });
      });
    },
  };
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

if (
  process.argv[1] &&
  canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))
) {
  process.once(
    'message',
    async (message: { config: BrowserUseConfig; path: string; record: SessionRecord }) => {
      let server: Awaited<ReturnType<typeof serveBrowserSession>> | undefined;
      const shutdown = () => {
        if (server) void server.stop('lost').finally(() => process.exit());
        else process.exit(1);
      };
      process.once('SIGTERM', shutdown);
      process.once('SIGINT', shutdown);
      const records = createWorkerRecordCallbacks(message.path, message.record);
      try {
        server = await serveBrowserSession(message.config, message.record.token, {
          ...(message.record.binding ? { browser: message.record.binding } : {}),
          onAcquire: records.onAcquire,
          onStop: records.onStop,
        });
        await records.markReady(server.port);
      } catch {
        await records.markStartupFailed();
        process.send?.({ ready: false });
        process.exitCode = 1;
      }
    },
  );
}
