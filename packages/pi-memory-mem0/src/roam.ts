import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type RoamProfile, ValidationError } from '@amaster.ai/pi-shared';
import { readBoundedConfig, resolveConfigDir, resolveHome } from '@amaster.ai/pi-shared/settings';
import { registerFeature as register } from './feature.js';
import type { ResolvedProviderInfo } from './provider.js';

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

// Each Work conversation has its own process. Never queue an overlapping
// delete: the approved batch may have kept that very record as its survivor.
function claimDeletion() {
  const db = new DatabaseSync(join(resolveHome(), 'roam', 'pi-memory-mem0', 'delete.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    return () => db.close();
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5)
      throw new ValidationError(
        'Mem0 deletion in progress. This request did not start. Review the remaining memories before retrying.',
      );
    throw error;
  }
}

async function resolveProvider(name: string, signal?: AbortSignal) {
  const [models, auth] = await Promise.all([
    config('models.json', signal),
    config('auth.json', signal),
  ]);
  signal?.throwIfAborted();
  const provider = fields(fields(models.providers)[name]);
  const stored = fields(auth[name]);
  const key = credential(stored.type === 'api_key' ? stored.key : provider.apiKey);
  const result: ResolvedProviderInfo = {};
  if (key) result.apiKey = key;
  if (typeof provider.baseUrl === 'string') result.baseUrl = provider.baseUrl;
  const first = Array.isArray(provider.models) ? fields(provider.models[0]) : {};
  const api = first.api ?? provider.api;
  if (typeof api === 'string') result.api = api;
  return result;
}

export function registerFeature(host: Parameters<typeof register>[0]) {
  register(host, resolveProvider, claimDeletion);
}
