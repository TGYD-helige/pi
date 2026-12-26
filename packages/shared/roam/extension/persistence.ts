import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function sessionStore(
  home: string,
  id: string,
  sessionId: string,
  cwd: string,
  persist: boolean,
  archive?: string,
) {
  type Saved = { type: 'custom'; id: string; customType: string; data: unknown };
  const entries: Saved[] = [];
  let db: DatabaseSync | undefined;
  const scope = createHash('sha256')
    .update(JSON.stringify([id, sessionId, cwd]))
    .digest('hex');
  async function restore() {
    if (!persist) return;
    const dir = join(home, 'roam', id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    db = new DatabaseSync(join(dir, 'sessions.sqlite'));
    db.exec(
      'PRAGMA busy_timeout=2000;CREATE TABLE IF NOT EXISTS snapshots(scope TEXT,kind TEXT,body TEXT,PRIMARY KEY(scope,kind))',
    );
    const rows = db
      .prepare(
        'SELECT body FROM snapshots WHERE scope=? AND length(cast(body as blob))<=8388608 LIMIT 8',
      )
      .all(scope);
    for (const row of rows) entries.push(JSON.parse(String(row.body)));
  }

  return {
    entries,
    restore,
    close: () => db?.close(),
    appendEntry(customType: string, data: unknown) {
      const entry: Saved = { type: 'custom', id: randomUUID(), customType, data };
      if (db) {
        if (customType === archive) {
          const body = JSON.stringify(entry);
          if (Buffer.byteLength(body) > 8388608)
            throw Error('Capture archive exceeds storage limit');
          db.exec('CREATE TABLE IF NOT EXISTS deferred(scope TEXT,id TEXT PRIMARY KEY,body TEXT)');
          db.prepare('INSERT INTO deferred(scope,id,body) VALUES(?,?,?)').run(
            scope,
            entry.id,
            body,
          );
          return;
        }
        const body = JSON.stringify(entry);
        if (Buffer.byteLength(body) > 8388608)
          throw Error('Session snapshot exceeds the storage limit');
        db.prepare('INSERT OR REPLACE INTO snapshots(scope,kind,body) VALUES(?,?,?)').run(
          scope,
          customType,
          body,
        );
        const index = entries.findIndex((e) => e.customType === customType);
        if (index >= 0) entries.splice(index, 1);
      }
      if (entries.length >= 512) entries.shift();
      entries.push(entry);
    },
  };
}
