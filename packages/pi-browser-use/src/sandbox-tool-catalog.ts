import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { type Tool, ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import { type BrowserUseConfig, buildSubprocessEnv, configToArgs } from './config.js';

const require = createRequire(import.meta.url);
const schema = 'pi.browser-use.sandbox-tool-catalog.v1';
const maxBytes = 512 * 1024;
const maxTools = 256;
const toolsSchema = ToolSchema.array().min(1).max(maxTools);

export interface SandboxToolCatalog {
  schema: typeof schema;
  profile: string;
  tools: Tool[];
  categories: Record<string, string>;
}

async function upstreamConfigMayApply(config: BrowserUseConfig): Promise<boolean> {
  const env = buildSubprocessEnv(process.env, config.envAllowlist, config.envBlocklist);
  if (env.CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY) return false;

  const windows = process.platform === 'win32';
  const configHome = windows ? env.LOCALAPPDATA : env.XDG_CONFIG_HOME;
  const homeKey = windows ? 'USERPROFILE' : 'HOME';
  // If filtering changes the child's home, its fallback path may differ.
  if (env[homeKey] !== process.env[homeKey]) return true;

  // Chrome DevTools MCP checks plugin data first, then the global config.
  const global =
    windows && configHome
      ? join(configHome, 'Google', 'cd4a', 'config.json')
      : join(
          !windows && configHome && isAbsolute(configHome)
            ? configHome
            : join(homedir(), '.config'),
          'cd4a',
          'config.json',
        );
  const paths = env.PLUGIN_DATA ? [join(env.PLUGIN_DATA, 'cd4a.config.json'), global] : [global];
  const exists = await Promise.all(
    paths.map(async (path) => {
      try {
        await lstat(path);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT';
      }
    }),
  );
  return exists.some(Boolean);
}

async function catalogProfile(config: BrowserUseConfig): Promise<string | undefined> {
  if (
    !config.session?.enabled ||
    config.sessionMode !== 'existing' ||
    !config.wsEndpoint ||
    config.wsHeaders ||
    config.extraArgs?.some((arg) => arg !== '--allow-unrestricted-paths') ||
    (await upstreamConfigMayApply(config))
  )
    return undefined;
  const manifest: unknown = require('chrome-devtools-mcp/package.json');
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    !('version' in manifest) ||
    typeof manifest.version !== 'string'
  )
    return undefined;
  const args = configToArgs(config).map((arg) =>
    arg.startsWith('--ws-endpoint=') ? '--ws-endpoint=<execution>' : arg,
  );
  return createHash('sha256')
    .update(JSON.stringify([manifest.version, args]))
    .digest('hex');
}

export async function createSandboxToolCatalog(
  config: BrowserUseConfig,
  tools: Tool[],
  categories: Record<string, string>,
): Promise<SandboxToolCatalog> {
  const profile = await catalogProfile(config);
  if (!profile)
    throw new Error('A retained Sandbox browser with a fixed tool profile is required.');
  const catalog = { schema, profile, tools, categories } satisfies SandboxToolCatalog;
  if (Buffer.byteLength(JSON.stringify(catalog)) > maxBytes || tools.length > maxTools)
    throw new Error('Browser tool catalog exceeds its size limit.');
  return catalog;
}

export async function readSandboxToolCatalog(
  config: BrowserUseConfig,
  signal?: AbortSignal,
): Promise<SandboxToolCatalog | undefined> {
  signal?.throwIfAborted();
  try {
    if (!config.session?.enabled) return undefined;
    const file = await open(new URL('./sandbox-tool-catalog.json', import.meta.url), 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return undefined;
      const buffer = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== stat.size) return undefined;
      const data: unknown = JSON.parse(buffer.toString('utf8'));
      if (
        !data ||
        typeof data !== 'object' ||
        !('schema' in data) ||
        data.schema !== schema ||
        !('profile' in data) ||
        typeof data.profile !== 'string' ||
        data.profile !== (await catalogProfile(config)) ||
        !('tools' in data) ||
        !('categories' in data) ||
        !data.categories ||
        typeof data.categories !== 'object' ||
        Array.isArray(data.categories)
      ) {
        return undefined;
      }
      const parsed = toolsSchema.safeParse(data.tools);
      if (
        !parsed.success ||
        new Set(parsed.data.map((tool) => tool.name)).size !== parsed.data.length
      )
        return undefined;
      const categories: Record<string, string> = Object.create(null);
      for (const tool of parsed.data) {
        const value: unknown = Object.hasOwn(data.categories, tool.name)
          ? Reflect.get(data.categories, tool.name)
          : undefined;
        if (typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(value))
          categories[tool.name] = value;
      }
      signal?.throwIfAborted();
      return { schema, profile: data.profile, tools: parsed.data, categories };
    } finally {
      await file.close();
    }
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}
