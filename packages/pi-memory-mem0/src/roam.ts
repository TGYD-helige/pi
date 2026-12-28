import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type RoamProfile, ValidationError } from '@amaster.ai/pi-shared';
import { readBoundedConfig, resolveConfigDir, resolveHome } from '@amaster.ai/pi-shared/settings';
import lockfile from 'proper-lockfile';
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

// Mark targets before DELETE so an interrupted request cannot leave an unsafe survivor.
function claimDeletion(targets: Iterable<string>, survivors: readonly string[] = []) {
  const dir = join(resolveHome(), 'roam', 'pi-memory-mem0', 'deletions');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = (id: string) => join(dir, createHash('sha256').update(id).digest('hex'));
  let release: () => void;
  try {
    release = lockfile.lockSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ELOCKED') throw error;
    throw new ValidationError(
      'Mem0 deletion in progress. This request did not start. Review the remaining memories before retrying.',
    );
  }
  const added = new Map<string, string>();
  function finish(unconfirmed: readonly string[] = []) {
    try {
      for (const id of unconfirmed) added.delete(id);
      for (const path of added.values()) rmSync(path, { force: true });
    } finally {
      release();
    }
  }
  try {
    for (const id of new Set(survivors)) {
      if (statSync(marker(id), { throwIfNoEntry: false })) {
        throw new ValidationError(
          'A previous deletion of a Mem0 survivor is unconfirmed. No deletions were started. Verify the record on the server before cleanup.',
        );
      }
    }
    for (const id of targets) {
      const path = marker(id);
      // Never clear a marker left by a previous attempt.
      if (statSync(path, { throwIfNoEntry: false })) continue;
      writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
      added.set(id, path);
    }
    return finish;
  } catch (error) {
    finish();
    throw error;
  }
}

async function resolveProviders(oss: Mem0ExtensionConfig['oss'], signal?: AbortSignal) {
  const names = embeddedProviderNames(oss);
  const providers = new Map<'llm' | 'embedder', ResolvedProviderInfo>();
  for (const role of ['embedder', 'llm'] as const) {
    const settings = oss?.[role]?.config;
    if (!settings?.apiKey && !settings?.api_key) providers.set(role, {});
  }
  if (!providers.size) return providers;
  const [models, auth] = await Promise.all([
    config('models.json', signal),
    config('auth.json', signal),
  ]);
  signal?.throwIfAborted();
  for (const [role, result] of providers) {
    const name = names[role];
    const provider = fields(fields(models.providers)[name]);
    const stored = fields(auth[name]);
    const key = credential(stored.type === 'api_key' ? stored.key : provider.apiKey);
    if (key) result.apiKey = key;
    const settings = oss?.[role]?.config;
    const explicit = settings?.baseURL || (role === 'embedder' && settings?.url);
    const registered = typeof provider.baseUrl === 'string' ? provider.baseUrl : undefined;
    if (typeof explicit === 'string' && explicit) {
      if (key && (!registered || new URL(explicit).origin !== new URL(registered).origin))
        throw new ValidationError(
          'Set an explicit Mem0 key for a different provider origin.',
          'configuration_error',
        );
      result.baseUrl = explicit;
    } else if (registered) result.baseUrl = registered;
    const first = Array.isArray(provider.models) ? fields(provider.models[0]) : {};
    const api = first.api ?? provider.api;
    if (typeof api === 'string') result.api = api;
  }
  return providers;
}

export function registerFeature(host: Parameters<typeof register>[0]) {
  register(host, resolveProviders, claimDeletion);
}
