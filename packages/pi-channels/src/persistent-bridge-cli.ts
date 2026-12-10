#!/usr/bin/env node
import { resolve } from 'node:path';
import { createPersistentFeishuBridgeFromConfig } from './persistent-bridge.js';

function parseArgs(argv: readonly string[]): {
  cwd: string;
  adapterName?: string;
  stateDir?: string;
  projectTrusted: boolean;
  help: boolean;
} {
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
      stateDir = argv[++i]!;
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

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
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
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.error(`[pi-channels] received ${signal}, shutting down persistent bridge`);
    void bridge
      .stop()
      .catch(() => {
        console.error('[pi-channels] error during persistent bridge shutdown');
        process.exitCode = 1;
      })
      .finally(() => {
        process.exit(process.exitCode ?? 0);
      });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  await bridge.start();
  console.error(
    `[pi-channels] persistent Feishu bridge ready (adapter=${bridge.adapterName}, stateDir=${bridge.stateDir})`,
  );
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[pi-channels] persistent bridge failed: ${message}`);
  process.exit(1);
});
