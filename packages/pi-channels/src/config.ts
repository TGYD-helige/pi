import { randomUUID } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ValidationError } from '@amaster.ai/pi-shared';
import { loadPiSettings, resolveConfigDir } from '@amaster.ai/pi-shared/settings';
import lockfile from 'proper-lockfile';
import type { ChannelConfig } from './types.js';

const SETTINGS_KEY = 'pi-channels';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function section(settings: Record<string, unknown>): ChannelConfig {
  const value = settings[SETTINGS_KEY];
  return isRecord(value) ? (value as ChannelConfig) : {};
}

function readSettingsFile(path: string) {
  try {
    const source = readFileSync(path, 'utf8');
    const parsed = JSON.parse(source);
    if (!isRecord(parsed)) throw new Error('Settings must be an object');
    return { source, settings: parsed };
  } catch {
    throw new ValidationError(
      'settings.json is unreadable or malformed. Fix the existing file before updating channel configuration; it has not been replaced.',
      'configuration_error',
    );
  }
}

function discoverLocalSettingsFiles(cwd: string, projectTrusted: boolean): string[] {
  if (!projectTrusted) return [];

  const found: string[] = [];
  const seen = new Set<string>();

  const add = (path: string) => {
    const resolved = resolve(path);
    if (seen.has(resolved) || !existsSync(resolved)) return;
    seen.add(resolved);
    found.push(resolved);
  };

  let current = resolve(cwd);
  const upwards: string[] = [];
  while (true) {
    upwards.push(join(current, '.pi', 'settings.json'));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  for (const path of upwards.reverse()) add(path);
  return found;
}

function mergeChannelConfig(base: ChannelConfig, override: ChannelConfig): ChannelConfig {
  return {
    adapters: {
      ...(base.adapters ?? {}),
      ...(override.adapters ?? {}),
    },
    routes: {
      ...(base.routes ?? {}),
      ...(override.routes ?? {}),
    },
    bridge: {
      ...(base.bridge ?? {}),
      ...(override.bridge ?? {}),
    },
  };
}

export function loadChannelConfig(cwd: string, projectTrusted = false): ChannelConfig {
  const config = loadPiSettings<ChannelConfig>(SETTINGS_KEY, { cwd, projectTrusted });

  const settingsFiles = discoverLocalSettingsFiles(cwd, projectTrusted);
  const local = settingsFiles.reduce(
    (merged, path) => mergeChannelConfig(merged, section(readSettingsFile(path).settings)),
    {} as ChannelConfig,
  );

  const merged = mergeChannelConfig(config, local);

  applyEnvOverrides(merged);
  if (process.env.DEBUG?.includes('pi-channels')) {
    console.error('[pi-channels] config', {
      cwd,
      settingsFiles,
      adapters: Object.keys(merged.adapters ?? {}),
      routes: Object.keys(merged.routes ?? {}),
      bridgeEnabled: Boolean(merged.bridge?.enabled),
    });
  }
  return merged;
}

export function updateLocalChannelConfig(
  cwd: string,
  update: (config: ChannelConfig) => ChannelConfig,
  projectTrusted = false,
): boolean {
  const agentSettingsFile = join(resolveConfigDir(), 'settings.json');
  const settingsFile =
    discoverLocalSettingsFiles(cwd, projectTrusted).at(-1) ??
    (existsSync(agentSettingsFile) ? agentSettingsFile : undefined);
  if (!settingsFile) return false;

  const path = realpathSync(settingsFile);
  const preview = readSettingsFile(path);
  const current = section(preview.settings);
  const next = update(current);
  if (next === current) return false;

  // Use Pi's settings lock only for captures that actually change a route.
  const release = lockfile.lockSync(path, { realpath: false });
  try {
    const checkUnchanged = () => {
      if (readFileSync(path, 'utf8') !== preview.source)
        throw new ValidationError(
          'Channel settings changed during capture. Retry with the latest settings.',
        );
    };
    checkUnchanged();
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      preview.settings[SETTINGS_KEY] = next;
      writeFileSync(temp, `${JSON.stringify(preview.settings, null, 2)}\n`, {
        flag: 'wx',
        mode: statSync(path).mode & 0o600,
      });
      checkUnchanged();
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
    return true;
  } finally {
    release();
  }
}

function applyEnvOverrides(config: ChannelConfig): void {
  if (process.env.FEISHU_APP_ID || process.env.FEISHU_APP_SECRET) {
    config.adapters ??= {};
    config.adapters.feishu ??= { type: 'feishu' };
    if (process.env.FEISHU_APP_ID) config.adapters.feishu.appId = process.env.FEISHU_APP_ID;
    if (process.env.FEISHU_APP_SECRET) {
      config.adapters.feishu.appSecret = process.env.FEISHU_APP_SECRET;
    }
  }

  if (process.env.WECOM_BOT_ID || process.env.WECOM_BOT_SECRET) {
    config.adapters ??= {};
    config.adapters.wecom ??= { type: 'wecom' };
    if (process.env.WECOM_BOT_ID) config.adapters.wecom.botId = process.env.WECOM_BOT_ID;
    if (process.env.WECOM_BOT_SECRET) config.adapters.wecom.secret = process.env.WECOM_BOT_SECRET;
  }

  if (process.env.DINGTALK_CLIENT_ID || process.env.DINGTALK_CLIENT_SECRET) {
    config.adapters ??= {};
    config.adapters.dingtalk ??= { type: 'dingtalk' };
    if (process.env.DINGTALK_CLIENT_ID) {
      config.adapters.dingtalk.clientId = process.env.DINGTALK_CLIENT_ID;
    }
    if (process.env.DINGTALK_CLIENT_SECRET) {
      config.adapters.dingtalk.clientSecret = process.env.DINGTALK_CLIENT_SECRET;
    }
    if (process.env.DINGTALK_ROBOT_CODE) {
      config.adapters.dingtalk.robotCode = process.env.DINGTALK_ROBOT_CODE;
    }
  }

  if (process.env.WEBHOOK_SECRET) {
    config.adapters ??= {};
    config.adapters.webhook ??= { type: 'webhook' };
    config.adapters.webhook.secret = process.env.WEBHOOK_SECRET;
  }
}
