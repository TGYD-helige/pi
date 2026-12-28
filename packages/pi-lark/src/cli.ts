import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  createOfficeCli,
  getOfficeCliSkillsDir,
  runOfficeCommand,
} from '@amaster.ai/pi-shared/office-cli';
import { readBoundedConfig } from '@amaster.ai/pi-shared/settings';
import lockfile from 'proper-lockfile';
import type { LarkConfig } from './config.js';

const NPM_PACKAGE = '@larksuite/cli';
const ensureCli = createOfficeCli('lark-cli', NPM_PACKAGE, join(homedir(), '.lark-cli'));

export function ensureLarkCli(signal?: AbortSignal) {
  return ensureCli(signal);
}

export async function initLarkCli(config: LarkConfig, signal?: AbortSignal): Promise<void> {
  const { appId, appSecret, domain } = config;
  if (!appId || !appSecret) throw new Error('appId and appSecret are required');
  const dir = process.env.LARKSUITE_CLI_CONFIG_DIR || join(homedir(), '.lark-cli');
  const path = join(dir, 'config.json');
  signal?.throwIfAborted();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const entry = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const file = entry?.isSymbolicLink() ? await realpath(path) : path;
  const release = await lockfile.lock(file, {
    realpath: false,
    retries: { retries: 12, minTimeout: 25, maxTimeout: 200 },
  });
  try {
    const limit = 1024 * 1024;
    const { parsed } = await readBoundedConfig(file, limit, signal).catch((error) => {
      if (error.code === 'ENOENT') return { parsed: {} };
      throw error;
    });
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw Error('Invalid Lark configuration');
    const apps = parsed.apps === undefined ? [] : parsed.apps;
    if (
      !Array.isArray(apps) ||
      apps.some((app) => !app || typeof app !== 'object' || Array.isArray(app))
    )
      throw Error('Invalid Lark apps');
    const current = apps.find((app) => app.appId === appId);
    const brand = domain === 'lark' ? 'lark' : 'feishu';
    const currentApp = current?.name || appId;
    if (apps.some((app) => app !== current && app.name === currentApp))
      throw Error('Conflicting Lark profile name');
    if (
      parsed.currentApp === currentApp &&
      current?.appSecret === appSecret &&
      current.brand === brand &&
      current.users !== undefined
    )
      return;
    const update = { users: [], ...current, appId, appSecret, brand };
    if (current) Object.assign(current, update);
    else apps.push(update);
    const content = `${JSON.stringify({ ...parsed, currentApp, apps }, null, 2)}\n`;
    if (Buffer.byteLength(content) > limit) throw Error('Lark configuration too large');
    const tmp = `${file}.${randomUUID()}`;
    try {
      await writeFile(tmp, content, { flag: 'wx', mode: 0o600, signal });
      signal?.throwIfAborted();
      await rename(tmp, file);
    } finally {
      await rm(tmp, { force: true });
    }
  } finally {
    await release();
  }
}

export async function getLarkCliSkillsDir(file: string, signal?: AbortSignal) {
  try {
    const { stdout } = await runOfficeCommand(file, ['skills', 'path'], { signal });
    const output = stdout.trim();
    if (output && existsSync(output)) return output;
  } catch {
    signal?.throwIfAborted();
  }
  return getOfficeCliSkillsDir(file, NPM_PACKAGE, 'skills', signal);
}
