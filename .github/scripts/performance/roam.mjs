// Node 26.15.1. Pass one or two directories of unpacked plugin archives.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { globSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const roots = process.argv.slice(2);
assert(
  roots.length === 1 || roots.length === 2,
  'Expected candidate or baseline and candidate directories',
);
const samples = roots.map(() => []);
async function measure({ bootstrap, source }, home, key) {
  const start = performance.now();
  const child = spawn(process.execPath, ['--input-type=module', '-e', bootstrap, 'pi-memory'], {
    cwd: home,
    env: { HOME: home, PI_CODING_AGENT_DIR: home, PI_AGENT_HOME: home, PATH: process.env.PATH },
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 30000,
  });
  const exit = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function call(request) {
    child.stdin.write(JSON.stringify({ ...request, id: ++id }) + '\n');
    const { value } = await lines.next();
    const frame = JSON.parse(value);
    assert.equal(frame.id, id);
    assert.equal(frame.error, undefined);
    return [frame, Buffer.byteLength(value) + 1];
  }
  try {
    assert(JSON.parse((await lines.next()).value).ready);
    const [first] = await call({ action: 'start', key, source, args: [] });
    assert(first.tools.some((t) => t.name === 'memory_read'));
    const startup = performance.now() - start;
    const durations = [];
    let bytes = 0;
    for (let i = -10; i < 100; i++) {
      const before = performance.now();
      const [reply, size] = await call({
        action: 'execute',
        args: ['memory_read', String(i), { target: 'memory' }],
      });
      const elapsed = performance.now() - before;
      assert.deepEqual(reply.value.structuredContent.entries, []);
      assert(!reply.value.isError);
      // A baseline may still publish its full schema on every read.
      if (roots.length === 1) assert.equal(reply.tools, undefined, 'Unchanged tool catalog resent');
      if (i >= 0) {
        durations.push(elapsed);
        bytes += size;
      }
    }
    durations.sort((a, b) => a - b);
    return {
      startupMs: startup,
      p50Ms: durations[49],
      p95Ms: durations[94],
      bytesPerReply: bytes / 100,
    };
  } finally {
    child.stdin.end();
    assert.deepEqual(await exit, [0, null]);
  }
}
const programs = await Promise.all(
  roots.map((root) => {
    const paths = globSync('*/dist/roam/program.ts', { cwd: root }).filter((p) =>
      /pi-memory-\d/.test(p),
    );
    assert.equal(paths.length, 1);
    return import(pathToFileURL(resolve(root, paths[0])));
  }),
);
for (let round = 0; round < 7; round++) {
  const indices = [...roots.keys()];
  for (const i of round % 2 ? indices.reverse() : indices) {
    const home = mkdtempSync(join(tmpdir(), 'pi-memory-roam-bench-'));
    try {
      const pair = await Promise.allSettled(
        ['a', 'b'].map((key) => measure(programs[i], home, key)),
      );
      samples[i].push(
        ...pair.map((result) => {
          if (result.status === 'rejected') throw result.reason;
          return result.value;
        }),
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
}
console.log(
  JSON.stringify(
    samples.map((runs, i) => ({
      root: roots[i],
      median: Object.fromEntries(
        Object.keys(runs[0]).map((key) => {
          const values = runs.map((r) => r[key]).sort((a, b) => a - b);
          return [key, (values[6] + values[7]) / 2];
        }),
      ),
      runs,
    })),
    null,
    2,
  ),
);
