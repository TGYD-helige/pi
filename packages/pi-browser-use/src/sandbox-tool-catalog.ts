import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { type Tool, ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import { type BrowserUseConfig, configToArgs } from './config.js';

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

function catalogProfile(config: BrowserUseConfig): string | undefined {
  if (
    !config.session?.enabled ||
    config.sessionMode !== 'existing' ||
    !config.wsEndpoint ||
    config.wsHeaders ||
    config.extraArgs?.some((arg) => arg !== '--allow-unrestricted-paths')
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

export function createSandboxToolCatalog(
  config: BrowserUseConfig,
  tools: Tool[],
  categories: Record<string, string>,
): SandboxToolCatalog {
  const profile = catalogProfile(config);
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
        data.profile !== catalogProfile(config) ||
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
