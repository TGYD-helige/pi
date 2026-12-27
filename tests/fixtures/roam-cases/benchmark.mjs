import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { read } from './paired.mjs';

// Only this test process and its descendants. RSS counts shared pages per process.
export function footprint() {
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' });
  assert.equal(ps.status, 0);
  const rows = ps.stdout
    .trim()
    .split('\n')
    .map((row) => row.trim().split(/\s+/).map(Number));
  const tree = new Set([process.pid]);
  for (const pid of tree)
    for (const [child, parent] of rows) if (parent === pid && child !== ps.pid) tree.add(child);
  return {
    processes: tree.size,
    rssKiB: rows.reduce((sum, [pid, , rss]) => sum + (tree.has(pid) ? rss : 0), 0),
  };
}
export async function benchmark({ call, started, remote, plugins }) {
  const query = async () =>
    assert.deepEqual((await call('pi_memory__tools__memory_read', read)).entries, []);
  await query();
  const firstReadMs = performance.now() - started;
  const warm = footprint();
  const durations = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    await query();
    durations.push(performance.now() - start);
  }
  durations.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      plugins,
      remote,
      firstReadMs,
      warm,
      after: footprint(),
      p50Ms: durations[9],
      p95Ms: durations[18],
    }),
  );
}
