// Roam starts a fresh process for every tool call. Keep coordination outside the project.

import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveHome } from '@amaster.ai/pi-shared/settings';
import { VideoGenError } from '../src/errors.js';
import { ActiveJobs } from '../src/jobs/store.js';
import { RateLimiter } from '../src/task.js';

function open(name: string) {
  const root = join(resolveHome(), 'pi-video-gen', 'roam');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return new DatabaseSync(join(root, name));
}

export class RoamJobs extends ActiveJobs {
  override acquire(jobDir: string) {
    // An empty transaction holds an OS lock. Even on process termination it is released.
    const key = createHash('sha256').update(realpathSync(jobDir)).digest('hex');
    const db = open(key + '.lock');
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch {
      db.close();
      throw new VideoGenError(
        'Cannot lock this video job. Check whether it is already running.',
        'job lock unavailable',
      );
    }
    return () => db.close();
  }
}

export class RoamQuota extends RateLimiter {
  constructor(
    private readonly minute?: number,
    private readonly day?: number,
  ) {
    super();
  }
  override async acquire(signal?: AbortSignal) {
    if (!this.minute && !this.day) return;
    const db = open('requests.sqlite');
    try {
      db.exec('PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS requests(ts INTEGER NOT NULL)');
      for (;;) {
        signal?.throwIfAborted();
        db.exec('BEGIN IMMEDIATE');
        const now = Date.now();
        db.prepare('DELETE FROM requests WHERE ts <= ?').run(now - 86400000);
        const row = db
          .prepare(
            'SELECT COUNT(*) AS total, COUNT(*) FILTER(WHERE ts>?) AS recent, MIN(ts) FILTER(WHERE ts>?) AS oldest FROM requests',
          )
          .get(now - 60000, now - 60000)!;
        if (this.day && Number(row.total) >= this.day)
          throw new VideoGenError(
            'Daily video request limit reached. No task submitted.',
            'daily rate limit',
          );
        if (!this.minute || Number(row.recent) < this.minute) {
          db.prepare('INSERT INTO requests VALUES (?)').run(now);
          db.exec('COMMIT');
          return;
        }
        db.exec('COMMIT');
        await sleep(Math.max(1, Number(row.oldest) + 60000 - now), undefined, { signal });
      }
    } finally {
      db.close();
    }
  }
}
