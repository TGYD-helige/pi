import assert from 'node:assert/strict';
import { test } from 'vitest';
import { loadChecks, syncChecks } from './fork-checks.mjs';

test('mirror reviewed CLI and Roam jobs on the PR SHA and update each check in place', async () => {
  const writes = [];
  const api = (path, body) => {
    writes.push({ path, body });
    return { id: writes.length };
  };
  const jobs = [
    'cli / Pi runtime smoke (Stage B)',
    'cli / Extension E2E (pi-task-scheduler)',
    'roam / Live E2E (pi-task-scheduler)',
    'roam / gate',
    'cli / CLI integration gate',
    'cli / Extension E2E (pi-memory)',
  ].map((name, i) => ({ name, id: i + 1, status: 'in_progress', conclusion: i === 5 ? 'skipped' : null }));
  const checks = new Map();
  const sync = () => syncChecks(jobs, checks, api, 'pr-sha', 'https://github.com/org/pi/actions/runs/84');
  await sync();
  await sync();
  assert.deepEqual(writes.map(w => w.body.name), [
    'CLI / Pi runtime smoke (Stage B)', 'CLI / Live E2E (pi-task-scheduler)', 'Roam / Live E2E (pi-task-scheduler)',
  ]);
  assert(writes.every(w => w.path === 'check-runs' && w.body.head_sha === 'pr-sha'));
  assert.equal(writes[2].body.details_url, 'https://github.com/org/pi/actions/runs/84/job/3');
  Object.assign(jobs[2], { status: 'completed', conclusion: 'failure' });
  await sync();
  assert.equal(writes.length, 4);
  assert.equal(writes[3].path, 'check-runs/3');
  assert.equal(writes[3].body.conclusion, 'failure');
});

test('a fresh reporter corrects a failed retry and finishes checks left pending by the observer', async () => {
  const run = 'https://github.com/org/pi/actions/runs/84';
  const stored = [];
  const api = (path, body) => {
    if (path.startsWith('commits/sha/check-runs?')) {
      return { total_count: stored.length, check_runs: structuredClone(stored) };
    }
    if (path === 'check-runs') {
      stored.push({ id: stored.length + 1, ...body });
      return stored.at(-1);
    }
    assert.match(path, /^check-runs\/\d+$/);
    Object.assign(stored[Number(path.split('/')[1]) - 1], body);
  };
  const cli = { name: 'cli / Extension E2E (pi-memory)', id: 10, conclusion: 'failure' };
  const roam = { name: 'roam / Live E2E (pi-memory)', id: 11, status: 'in_progress' };
  await syncChecks([cli, roam], new Map(), api, 'sha', run);
  await syncChecks([cli], new Map(), api, 'sha', run + '1');
  const retry = [{ ...cli, id: 12, conclusion: 'success' }, { ...roam, conclusion: 'success' }];
  await syncChecks(retry, await loadChecks(api, 'sha', run), api, 'sha', run);
  assert.deepEqual(stored.map(c => c.conclusion), ['success', 'success', 'failure']);
  assert.equal(stored[0].details_url, run + '/job/12');
  assert.equal(stored[1].status, 'completed');
});
