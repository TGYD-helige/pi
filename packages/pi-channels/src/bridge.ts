import { type ChildProcess, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfigDir } from '@amaster.ai/pi-shared/settings';
import {
  DefaultPackageManager,
  getPackageDir,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import {
  ChannelBridge,
  type ChannelPrompt,
  formatBridgePrompt,
  resolveDefaultBridgeModel,
  resolveDefaultBridgeProvider,
  trimToNull,
} from './bridge-core.js';
import type { ChannelRegistry } from './registry.js';
import type { BridgeConfig } from './types.js';

export class ChatBridge extends ChannelBridge {
  constructor(config: BridgeConfig | undefined, cwd: string, registry: ChannelRegistry) {
    super(config, cwd, registry, runPrompt);
  }

  protected override get sessionApiBase(): string {
    const port = trimToNull(process.env.DESKTOP_PORT) ?? trimToNull(process.env.PORT);
    return super.sessionApiBase || (port ? `http://127.0.0.1:${port}` : '');
  }
}
const runPrompt: ChannelPrompt = (options) => {
  return new Promise((resolve) => {
    const args = ['-p', '--offline', '--no-extensions'];
    if (options.sessionFile) {
      args.push('--session', options.sessionFile);
    } else {
      args.push('--no-session');
    }
    const model = options.model ?? resolveDefaultBridgeModel();
    const provider = options.provider ?? resolveDefaultBridgeProvider(model);
    if (shouldAttachBridgeProvider(provider)) {
      args.push('-e', resolveBridgeProviderExtensionPath());
    }
    // The child always runs with `--no-extensions`; the allowlist only adds back
    // the extension sources an operator named explicitly.
    for (const source of normalizeExtensionSources(options.extensions)) {
      args.push('-e', resolveInstalledExtensionSource(source));
    }
    if (provider) args.push('--provider', provider);
    if (model) args.push('--model', model);
    for (const attachment of options.attachments ?? []) {
      if (attachment.type === 'image') args.push(`@${attachment.path}`);
    }
    args.push(formatBridgePrompt(options.prompt));
    let command: string;
    let commandArgs: string[];
    try {
      const resolvedCommand = resolvePiCommand(options.piBin, options.cwd);
      command = resolvedCommand.command;
      commandArgs = [...resolvedCommand.argsPrefix, ...args];
    } catch (error) {
      resolve({
        ok: false,
        response: '',
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    if (process.env.DEBUG?.includes('pi-channels')) {
      console.error('[pi-channels] bridge_run_prompt', {
        cwd: options.cwd,
        command,
        provider,
        model,
        sessionFile: options.sessionFile,
        extensions: normalizeExtensionSources(options.extensions),
        hasAnthropicBaseUrl: Boolean(process.env.ANTHROPIC_BASE_URL),
        hasAnthropicApiKey: Boolean(process.env.ANTHROPIC_API_KEY),
        providerExtension: shouldAttachBridgeProvider(provider)
          ? resolveBridgeProviderExtensionPath()
          : undefined,
      });
    }

    let child: ChildProcess;
    try {
      child = spawn(command, commandArgs, {
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...(options.env ?? {}) },
        timeout: options.timeoutMs,
      });
    } catch (error) {
      resolve({
        ok: false,
        response: '',
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const abort = () => child.kill('SIGTERM');
    options.signal?.addEventListener('abort', abort, { once: true });

    child.on('close', (code) => {
      options.signal?.removeEventListener('abort', abort);
      const response = stdout.trim();
      if (options.signal?.aborted) {
        resolve({ ok: false, response: response || '(aborted)', error: 'Aborted' });
      } else if (code === 0) {
        resolve({ ok: true, response: response || '(no output)' });
      } else {
        resolve({ ok: false, response, error: stderr.trim() || `Exit code ${code ?? 1}` });
      }
    });

    child.on('error', (error) => {
      options.signal?.removeEventListener('abort', abort);
      resolve({ ok: false, response: '', error: error.message });
    });
  });
};
function shouldAttachBridgeProvider(provider: string | null): boolean {
  return provider === 'anthropic-compatible';
}

function resolveBridgeProviderExtensionPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'bridge-provider.js');
}

export function resolvePiCommand(
  configured: string,
  cwd: string,
  packageDir = getPackageDir(),
): { command: string; argsPrefix: string[] } {
  const explicit = trimToNull(configured) ?? trimToNull(process.env.PI_CHANNELS_PI_BIN);
  if (explicit) {
    if (isAbsolute(explicit)) {
      const command = realpathSync.native(explicit);
      if (isInsideWorkspace(command, cwd)) {
        throw new Error('Channel bridge Pi binary must be outside the workspace.');
      }
      return { command, argsPrefix: [] };
    }
    if (explicit.includes('/') || explicit.includes('\\')) {
      throw new Error(
        'Channel bridge Pi binary must be an absolute path or executable name on PATH.',
      );
    }
    const command = resolvePiBinaryOnPath(explicit, cwd);
    if (command) return { command, argsPrefix: [] };
    throw new Error(`Channel bridge Pi binary "${explicit}" was not found on PATH.`);
  }

  const cliPath = join(packageDir, 'dist', 'cli.js');
  if (existsSync(cliPath)) {
    return {
      command: realpathSync.native(process.execPath),
      argsPrefix: [realpathSync.native(cliPath)],
    };
  }

  const command = resolvePiBinaryOnPath('pi', cwd);
  if (command) return { command, argsPrefix: [] };
  throw new Error(
    `Channel bridge could not find Pi CLI at "${cliPath}" or on PATH; set ` +
      'pi-channels.bridge.piBin or PI_CHANNELS_PI_BIN to an absolute path or executable name on PATH.',
  );
}

function resolvePiBinaryOnPath(name: string, cwd: string): string | null {
  const executableNames =
    process.platform === 'win32' && !name.toLowerCase().endsWith('.exe')
      ? [`${name}.exe`, name]
      : [name];
  for (const rawEntry of (process.env.PATH ?? '').split(delimiter)) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, '$1');
    if (!entry || !isAbsolute(entry)) continue;
    for (const executableName of executableNames) {
      const candidate = join(entry, executableName);
      if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
      const command = realpathSync.native(candidate);
      if (isInsideWorkspace(command, cwd)) continue;
      if (process.platform !== 'win32') {
        try {
          accessSync(command, constants.X_OK);
        } catch {
          continue;
        }
      }
      return command;
    }
  }
  return null;
}

function isInsideWorkspace(command: string, cwd: string): boolean {
  const canonicalCwd = existsSync(cwd) ? realpathSync.native(cwd) : resolve(cwd);
  const pathFromCwd = relative(canonicalCwd, command);
  return (
    pathFromCwd === '' ||
    (pathFromCwd !== '..' && !pathFromCwd.startsWith(`..${sep}`) && !isAbsolute(pathFromCwd))
  );
}

/**
 * Map `npm:`/`git:` sources onto the user-scope install so the offline child can load them.
 * The child runs with `--offline`, and Pi resolves those sources into a temporary install dir;
 * when that dir is missing, offline mode skips the source without an error.
 * Sources that are not installed stay untouched so Pi still reports them normally.
 * Parsing and install paths come from Pi's own package manager so they stay in sync.
 */
function resolveInstalledExtensionSource(source: string): string {
  if (!source.startsWith('npm:') && !source.startsWith('git:')) return source;
  const spec = source.slice(source.indexOf(':') + 1).trim();
  if (!spec) return source;
  try {
    const packageManager = new DefaultPackageManager({
      cwd: process.cwd(),
      agentDir: resolveConfigDir(),
      settingsManager: SettingsManager.inMemory(),
    });
    return packageManager.getInstalledPath(source, 'user') ?? source;
  } catch (error) {
    // Keep the raw source so Pi reports the problem instead of dropping the entry.
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[pi-channels] failed to resolve extension source ${source}: ${message}`);
    return source;
  }
}

/** Bridge extension allowlist: trimmed, de-duplicated, never a CLI flag. */
function normalizeExtensionSources(values: readonly string[] | undefined): string[] {
  const sources: string[] = [];
  const seen = new Set<string>();
  for (const value of values ?? []) {
    const source = trimToNull(typeof value === 'string' ? value : undefined);
    if (!source || source.startsWith('-') || seen.has(source)) continue;
    seen.add(source);
    sources.push(source);
  }
  return sources;
}
