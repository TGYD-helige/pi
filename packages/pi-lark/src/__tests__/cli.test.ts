import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initLarkCli } from '../cli.js';

describe('initLarkCli', () => {
  let configDir: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'pi-lark-cli-'));
    originalEnv = { ...process.env };
    process.env.LARKSUITE_CLI_CONFIG_DIR = configDir;
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(configDir, { recursive: true, force: true });
  });

  it.each([
    undefined,
    'old',
  ])('selects the configured app when currentApp is %s', async (currentApp) => {
    const file = join(configDir, 'config.json');
    const app = { appId: 'b', appSecret: 'second' };
    const apps = [{ appId: 'old' }, { ...app, name: 'work', brand: 'feishu', users: [] }];
    writeFileSync(file, JSON.stringify({ currentApp, apps }));
    await initLarkCli(app);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ currentApp: 'work', apps });
  });

  it('preserves users and concurrent app updates', async () => {
    const file = join(configDir, 'config.json');
    await initLarkCli({ appId: 'a', appSecret: 'first' });
    writeFileSync(file, JSON.stringify({ x: 1, apps: [{ appId: 'a', users: ['user'] }] }));
    await Promise.all(['a', 'b'].map((appId) => initLarkCli({ appId, appSecret: 'second' })));
    const result = JSON.parse(readFileSync(file, 'utf8'));
    expect(result.x).toBe(1);
    expect(result.apps).toEqual([
      { appId: 'a', appSecret: 'second', brand: 'feishu', users: ['user'] },
      { appId: 'b', appSecret: 'second', brand: 'feishu', users: [] },
    ]);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.each(['{', 'null', '{"apps":null}'])('keeps invalid config %s intact', async (raw) => {
    const file = join(configDir, 'config.json');
    const app = { appId: 'a', appSecret: 'first' };
    await initLarkCli(app);
    writeFileSync(file, raw);
    await expect(initLarkCli(app)).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe(raw);
  });

  it('updates the shared target without replacing a config symlink', async () => {
    const target = join(configDir, 'shared.json');
    const link = join(configDir, 'config.json');
    writeFileSync(target, JSON.stringify({ existing: true }));
    symlinkSync('shared.json', link);

    await initLarkCli({ appId: 'a', appSecret: 'first' });

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toMatchObject({
      existing: true,
      currentApp: 'a',
      apps: [{ appId: 'a', appSecret: 'first' }],
    });
    if (process.platform !== 'win32') expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  it('preserves a dangling config symlink on failure', async () => {
    const link = join(configDir, 'config.json');
    symlinkSync('missing.json', link);

    await expect(initLarkCli({ appId: 'a', appSecret: 'first' })).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('writes config.json with correct content', async () => {
    await initLarkCli({ appId: 'cli_abc', appSecret: 'secret123', domain: 'feishu' });

    const configFile = join(configDir, 'config.json');
    expect(existsSync(configFile)).toBe(true);

    const content = JSON.parse(readFileSync(configFile, 'utf-8'));
    expect(content.apps).toHaveLength(1);
    expect(content.apps[0].appId).toBe('cli_abc');
    expect(content.apps[0].appSecret).toBe('secret123');
    expect(content.apps[0].brand).toBe('feishu');
  });

  it('uses lark brand when domain is lark', async () => {
    await initLarkCli({ appId: 'cli_abc', appSecret: 'secret123', domain: 'lark' });

    const configFile = join(configDir, 'config.json');
    const content = JSON.parse(readFileSync(configFile, 'utf-8'));
    expect(content.apps[0].brand).toBe('lark');
  });

  it('defaults to feishu brand when domain is unset', async () => {
    await initLarkCli({ appId: 'cli_abc', appSecret: 'secret123' });

    const configFile = join(configDir, 'config.json');
    const content = JSON.parse(readFileSync(configFile, 'utf-8'));
    expect(content.apps[0].brand).toBe('feishu');
  });

  it('rejects when appId is missing', async () => {
    await expect(initLarkCli({ appSecret: 'secret123' })).rejects.toThrow(
      'appId and appSecret are required',
    );
  });

  it('rejects when appSecret is missing', async () => {
    await expect(initLarkCli({ appId: 'cli_abc' })).rejects.toThrow(
      'appId and appSecret are required',
    );
  });

  it('creates config directory if it does not exist', async () => {
    const nested = join(configDir, 'sub', 'dir');
    process.env.LARKSUITE_CLI_CONFIG_DIR = nested;

    await initLarkCli({ appId: 'cli_abc', appSecret: 'secret123' });

    expect(existsSync(join(nested, 'config.json'))).toBe(true);
  });
});
