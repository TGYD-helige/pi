import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type RoamProfile, ValidationError } from '@amaster.ai/pi-shared';
import { readBoundedConfig, resolveConfigDir, resolveHome } from '@amaster.ai/pi-shared/settings';
import { registerFeature as register } from './feature.js';
import { embeddedProviderNames, type ResolvedProviderInfo } from './provider.js';
import type { Mem0ExtensionConfig } from './types.js';

export const profile = {
  approval: 'mem0',
  warnings: [
    [
      'Mem0 memory write failed',
      'Memory write failed. Capture paused with pending turns retained.',
    ],
    [
      'Mem0 returned no extraction result',
      'Memory write outcome is unknown. Capture paused with pending turns retained. Check stored memories before retrying.',
    ],
    ['Capture paused; pending turns remain', 'Capture paused with pending turns retained.'],
    [
      'Mem0 automatic capture skipped',
      'Automatic capture skipped. Check the pending outbox and turn size.',
    ],
    [
      'Mem0 capture could not be saved',
      'Automatic capture could not be saved. Check storage on the Work machine.',
    ],
  ],
  persist: true,
  archive: 'mem0-deferred-capture',
  external: ['mem0ai'],
} satisfies RoamProfile;

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
}

async function config(name: string, signal?: AbortSignal) {
  try {
    const { parsed } = await readBoundedConfig(join(resolveConfigDir(), name), 1024 * 1024, signal);
    return fields(parsed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw Error('Cannot read Work provider configuration.');
  }
}

// Embedded Mem0 makes its own requests on Work. Only resolve credentials on
// that machine, and never execute shell commands from a configuration file.
function credential(value: unknown) {
  if (typeof value !== 'string' || !value) return;
  if (value.startsWith('!')) throw Error('Configure a Work environment key for embedded Mem0.');
  return value.replace(
    /\$(?:([!$])|\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g,
    (_, literal, braced, name) => {
      if (literal) return literal;
      const resolved = process.env[braced ?? name];
      if (!resolved) throw Error('Missing Work provider environment variable.');
      return resolved;
    },
  );
}

// Commit the intent before a backend can receive DELETE. Exclusive mode keeps
// the lock across that commit until close, even if another session starts.
function claimDeletion(targets: Iterable<string>, survivors: readonly string[] = []) {
  const db = new DatabaseSync(join(resolveHome(), 'roam', 'pi-memory-mem0', 'delete.sqlite'));
  const digest = (id: string) => createHash('sha256').update(id).digest('hex');
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    db.exec('CREATE TABLE IF NOT EXISTS unconfirmed (digest TEXT PRIMARY KEY)');
    const pending = db.prepare('SELECT 1 FROM unconfirmed WHERE digest = ?');
    for (const id of new Set(survivors)) {
      if (pending.get(digest(id))) {
        throw new ValidationError(
          'A previous deletion of a Mem0 survivor is unconfirmed. No deletions were started. Verify the record on the server before cleanup.',
        );
      }
    }
    const save = db.prepare('INSERT OR IGNORE INTO unconfirmed VALUES (?)');
    const added = new Map<string, string>();
    for (const id of targets) {
      const hash = digest(id);
      if (save.run(hash).changes) added.set(id, hash);
    }
    db.exec('COMMIT');
    return (unconfirmed: readonly string[] = []) => {
      try {
        // A refused retry cannot clear an earlier request's unresolved outcome.
        for (const id of unconfirmed) added.delete(id);
        if (!added.size) return;
        db.exec('BEGIN');
        const clear = db.prepare('DELETE FROM unconfirmed WHERE digest = ?');
        for (const hash of added.values()) clear.run(hash);
        db.exec('COMMIT');
      } finally {
        db.close();
      }
    };
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5)
      throw new ValidationError(
        'Mem0 deletion in progress. This request did not start. Review the remaining memories before retrying.',
      );
    throw error;
  }
}

async function resolveProviders(oss: Mem0ExtensionConfig['oss'], signal?: AbortSignal) {
  const names = embeddedProviderNames(oss);
  const providers = new Map<string, ResolvedProviderInfo>();
  for (const role of ['embedder', 'llm'] as const) {
    const settings = oss?.[role]?.config;
    if (!settings?.apiKey && !settings?.api_key) providers.set(names[role], {});
  }
  if (!providers.size) return providers;
  const [models, auth] = await Promise.all([
    config('models.json', signal),
    config('auth.json', signal),
  ]);
  signal?.throwIfAborted();
  for (const [name, result] of providers) {
    const provider = fields(fields(models.providers)[name]);
    const stored = fields(auth[name]);
    const key = credential(stored.type === 'api_key' ? stored.key : provider.apiKey);
    if (key) result.apiKey = key;
    if (typeof provider.baseUrl === 'string') result.baseUrl = provider.baseUrl;
    const first = Array.isArray(provider.models) ? fields(provider.models[0]) : {};
    const api = first.api ?? provider.api;
    if (typeof api === 'string') result.api = api;
  }
  return providers;
}

export function registerFeature(host: Parameters<typeof register>[0]) {
  register(host, resolveProviders, claimDeletion);
}
