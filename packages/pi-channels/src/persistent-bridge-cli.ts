#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPersistentFeishuBridgeFromConfig } from './persistent-bridge.js';

export interface ParsedBridgeCliArgs {
  cwd: string;
  adapterName?: string;
  stateDir?: string;
  projectTrusted: boolean;
  help: boolean;
}

export function parseBridgeCliArgs(argv: readonly string[]): ParsedBridgeCliArgs {
  let cwd = process.cwd();
  let adapterName: string | undefined;
  let stateDir: string | undefined;
  let projectTrusted = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--cwd' && argv[i + 1]) {
      cwd = resolve(argv[++i]!);
    } else if (arg === '--adapter' && argv[i + 1]) {
      adapterName = argv[++i]!;
    } else if (arg === '--state-dir' && argv[i + 1]) {
      stateDir = resolve(argv[++i]!);
    } else if (arg === '--project-trusted') {
      projectTrusted = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    cwd,
    ...(adapterName ? { adapterName } : {}),
    ...(stateDir ? { stateDir } : {}),
    projectTrusted,
    help,
  };
}

function sanitizedStartupDiagnostic(error: unknown): string {
  if (error instanceof Error) {
    if (error.message.startsWith('Unknown argument:')) return error.message;
    if (error.message.startsWith('No adapter ')) return error.message;
    if (error.message.startsWith('Persistent bridge ')) return error.message;
    if (error.message.startsWith('Feishu adapter ')) return error.message;
    if (error.message.includes('requires encryptKey')) return error.message;
    if (error.message.startsWith('Unsupported Feishu ')) return error.message;
    return `${error.name || 'Error'}: startup failed`;
  }
  return 'Unexpected startup error';
}

async function main(): Promise<void> {
  const parsed = parseBridgeCliArgs(process.argv.slice(2));
  if (parsed.help) {
    console.error(
      [
        'Usage: pi-channels-bridge [--cwd <dir>] [--adapter <name>] [--state-dir <dir>] [--project-trusted]',
        '',
        'Runs an opt-in persistent Feishu channel bridge independently of the interactive Pi CLI.',
      ].join('\n'),
    );
    return;
  }

  const bridge = createPersistentFeishuBridgeFromConfig({
    cwd: parsed.cwd,
    projectTrusted: parsed.projectTrusted,
    ...(parsed.adapterName ? { adapterName: parsed.adapterName } : {}),
    ...(parsed.stateDir ? { stateDir: parsed.stateDir } : {}),
  });

  let stopping = false;
  const onSigint = () => shutdown('SIGINT');
  const onSigterm = () => shutdown('SIGTERM');
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.error(`[pi-channels] received ${signal}, shutting down persistent bridge`);
    void (async () => {
      try {
        await bridge.stop();
        if (bridge.hasActiveLock()) {
          // Keep the CLI PID alive until in-flight session writers settle and release the lock,
          // so a replacement daemon cannot reclaim the lock while a worker still writes the file.
          process.exitCode = 1;
          await bridge.waitForLockRelease();
        }
      } catch {
        console.error('[pi-channels] error during persistent bridge shutdown');
        process.exitCode = 1;
      } finally {
        process.off('SIGINT', onSigint);
        process.off('SIGTERM', onSigterm);
        process.exit(process.exitCode ?? 0);
      }
    })();
  };

  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  await bridge.start();
  console.error(
    `[pi-channels] persistent Feishu bridge ready (adapter=${bridge.adapterName}, stateDir=${bridge.stateDir})`,
  );
}

function isDirectExecution(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    return realpathSync(entryArg) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main().catch((error) => {
    console.error(`[pi-channels] persistent bridge failed: ${sanitizedStartupDiagnostic(error)}`);
    process.exit(1);
  });
}
