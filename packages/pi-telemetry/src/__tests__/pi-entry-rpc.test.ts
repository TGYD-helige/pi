import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HOST_PEER = '@earendil-works/pi-coding-agent';
const FALLBACK_WARNING = '[pi-telemetry] Pi runtime module is unavailable';
const MISSING_PEER_ERROR = `Cannot find package '${HOST_PEER}'`;
const isWindows = process.platform === 'win32';

const testDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(testDir, '../..');
const repoRoot = resolve(packageRoot, '../..');

interface RpcEvent {
  type: string;
  [key: string]: unknown;
}

interface RpcProbe {
  exitCode: number | null;
  events: RpcEvent[];
  stdout: string;
  stderr: string;
  spawnError?: unknown;
}

function quoteForShell(value: string): string {
  return /^[A-Za-z0-9_./\\:-]+$/.test(value) ? value : `"${value.replace(/"/g, '\\"')}"`;
}

/** Runs one Pi RPC process and collects its framed stdout events with bounded output. */
function runRpcProbe(options: {
  cli: string;
  entryPath: string;
  cwd: string;
  agentDir: string;
  timeoutMs: number;
}): Promise<RpcProbe> {
  const { cli, entryPath, cwd, agentDir, timeoutMs } = options;
  return new Promise((resolvePromise, rejectPromise) => {
    // Fresh env like tests/eval/rpc-tool-errors.mjs: no NODE_PATH, no repo cwd modules, no
    // inherited telemetry correlation. Undefined keys (SystemRoot on Linux) are dropped by spawn.
    const child = spawn(
      process.execPath,
      [
        cli,
        '--mode',
        'rpc',
        '--no-session',
        '--no-context-files',
        '--offline',
        '--no-extensions',
        '--no-skills',
        '--no-prompt-templates',
        '--no-themes',
        '-e',
        entryPath,
      ],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: cwd,
          USERPROFILE: cwd,
          PI_CODING_AGENT_DIR: agentDir,
          PI_AGENT_HOME: agentDir,
          TERM: 'dumb',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let timedOut = false;
    let spawnError: unknown;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes <= 256 * 1024) stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-128 * 1024);
    });
    child.once('error', (error) => {
      spawnError = error;
    });
    const closed = new Promise<number | null>((finish) =>
      child.once('close', (code) => finish(code)),
    );
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    void (async () => {
      try {
        child.stdin.write(`${JSON.stringify({ type: 'get_state' })}\n`);
        child.stdin.end();
        const exitCode = await closed;
        if (spawnError) throw spawnError;
        expect(
          timedOut,
          `Pi RPC timed out after ${timeoutMs} ms\nstderr: ${stderr.slice(0, 2000)}`,
        ).toBe(false);
        // stdout carries only the RPC protocol: every line must be a framed record.
        const events: RpcEvent[] = [];
        for (const line of stdout.split('\n')) {
          if (!line.trim()) continue;
          events.push(JSON.parse(line) as RpcEvent);
        }
        resolvePromise({ exitCode, events, stdout, stderr });
      } catch (error) {
        rejectPromise(error);
      } finally {
        clearTimeout(timeout);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await closed;
      }
    })();
  });
}

describe('pi-entry through Pi RPC without the host peer on disk', () => {
  it('loads the packed built entry, starts enabled, and reports telemetry ready (issue #389)', {
    timeout: 120_000,
  }, async () => {
    const require = createRequire(import.meta.url);
    const tsc = require.resolve('typescript/bin/tsc');

    // Build the real ESM entry from source. The project includes src/**/*.ts and excludes
    // tests, so dist/index.js is produced without touching tracked files.
    execFileSync(
      process.execPath,
      [tsc, '-b', join(packageRoot, 'tsconfig.json'), '--pretty', 'false'],
      { cwd: repoRoot, stdio: 'pipe' },
    );

    const scratch = await mkdtemp(join(tmpdir(), 'pi-telemetry-entry-rpc-'));
    try {
      // Pack the built package and validate the real artifact and manifest.
      const packDir = join(scratch, 'pack');
      await mkdir(packDir);
      const packArgs = ['pack', '--ignore-scripts', '--pack-destination', packDir];
      execFileSync(
        isWindows ? 'npm.cmd' : 'npm',
        isWindows ? packArgs.map(quoteForShell) : packArgs,
        {
          cwd: packageRoot,
          shell: isWindows,
          stdio: 'pipe',
        },
      );
      const tarball = (await readdir(packDir)).find((name) => name.endsWith('.tgz'));
      expect(tarball, 'npm pack must produce one tarball').toBeDefined();
      const extractDir = join(scratch, 'extracted');
      await mkdir(extractDir);
      execFileSync('tar', ['-xzf', join(packDir, tarball!), '-C', extractDir], { stdio: 'pipe' });
      const packaged = join(extractDir, 'package');
      const manifest = JSON.parse(await readFile(join(packaged, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
        pi?: { extensions?: string[] };
      };
      expect(manifest.pi?.extensions).toEqual(['./dist/index.js']);
      expect(existsSync(join(packaged, 'dist', 'index.js'))).toBe(true);

      // Make runtime dependencies resolvable from the unpacked package without placing the
      // optional host peer on disk: Pi's loader maps the static host imports itself.
      const packagedNodeModules = join(packaged, 'node_modules');
      await mkdir(packagedNodeModules, { recursive: true });
      for (const dependency of Object.keys(manifest.dependencies ?? {})) {
        if (dependency === HOST_PEER) continue;
        const target = await realpath(join(packageRoot, 'node_modules', dependency));
        const link = join(packagedNodeModules, dependency);
        await mkdir(dirname(link), { recursive: true });
        await symlink(target, link, isWindows ? 'junction' : 'dir');
      }
      expect(existsSync(join(packagedNodeModules, HOST_PEER))).toBe(false);

      // Library imports must still work without Pi's module mapping.
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import assert from 'node:assert/strict';
           import factory, { NoopRuntimeEventExporter } from '@amaster.ai/pi-telemetry';
           import extension from '@amaster.ai/pi-telemetry/extension';
           assert.equal(factory, extension);
           assert.equal(typeof NoopRuntimeEventExporter, 'function');`,
        ],
        { cwd: packaged, stdio: 'pipe' },
      );

      // Isolated cwd and agent dir. Telemetry is enabled against a local unreachable OTLP
      // endpoint: session_start takes the enabled path and never touches the network.
      const workDir = join(scratch, 'work');
      const agentDir = join(workDir, 'agent');
      await mkdir(agentDir, { recursive: true });
      await writeFile(
        join(agentDir, 'settings.json'),
        JSON.stringify({
          'pi-telemetry': {
            serviceName: 'pi-telemetry-entry-test',
            otel: { enabled: true, endpoint: 'http://127.0.0.1:9' },
          },
        }),
      );

      // Spawn the Pi CLI from the package devDependency, not from any repo cwd resolution.
      const hostDir = await realpath(join(packageRoot, 'node_modules', HOST_PEER));
      const hostManifest = JSON.parse(await readFile(join(hostDir, 'package.json'), 'utf8')) as {
        bin: { pi: string };
      };
      const probe = await runRpcProbe({
        cli: join(hostDir, hostManifest.bin.pi),
        entryPath: packaged,
        cwd: workDir,
        agentDir,
        timeoutMs: 30_000,
      });

      expect(probe.spawnError).toBeUndefined();
      expect(probe.exitCode, `Pi RPC stderr: ${probe.stderr}`).toBe(0);
      expect(
        probe.events.some(
          (event) =>
            event.type === 'response' && event.command === 'get_state' && event.success === true,
        ),
        `get_state response missing: ${probe.stdout.slice(0, 2000)}`,
      ).toBe(true);
      expect(
        probe.events.some(
          (event) =>
            event.type === 'extension_ui_request' &&
            event.method === 'setStatus' &&
            event.statusKey === 'telemetry' &&
            event.statusText === 'telemetry: ready',
        ),
        `telemetry ready status missing: ${JSON.stringify(probe.events).slice(0, 2000)}`,
      ).toBe(true);
      expect(probe.events.some((event) => event.type === 'extension_error')).toBe(false);
      expect(probe.stdout).not.toContain(FALLBACK_WARNING);
      expect(probe.stderr).not.toContain(FALLBACK_WARNING);
      expect(probe.stdout).not.toContain(MISSING_PEER_ERROR);
      expect(probe.stderr).not.toContain(MISSING_PEER_ERROR);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
