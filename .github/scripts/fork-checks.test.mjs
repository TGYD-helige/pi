import assert from 'node:assert/strict';
import { test } from 'vitest';
import { api as githubApi, loadChecks, syncChecks } from './fork-checks.mjs';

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
    return Object.assign(stored[Number(path.split('/')[1]) - 1], body);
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

test('a failed check update does not prevent other results from being published', async () => {
  const jobs = ['pi-memory', 'pi-goal'].map((pkg, id) => ({
    id, name: 'cli / Extension E2E (' + pkg + ')', conclusion: 'success',
  }));
  const writes = [];
  const api = async (path) => {
    writes.push(path);
    if (path === 'check-runs/1') throw Error('failed first write');
    return { id: 2 };
  };
  const checks = new Map([['CLI / Live E2E (pi-memory)', { id: 1, status: 'in_progress' }]]);
  await assert.rejects(syncChecks(jobs, checks, api, 'sha', 'url'));
  assert.deepEqual(writes, ['check-runs/1', 'check-runs']);
});

test('transient reads retry twice at most and authorization failures and writes stop immediately', async () => {
  const statuses = [503, 200, 503, 503, 503, 401, 503];
  const request = async () => new Response('{}', { status: statuses.shift() });
  const wait = async () => {};
  assert.deepEqual(await githubApi('jobs', undefined, request, wait), {});
  await assert.rejects(githubApi('jobs', undefined, request, wait), /HTTP 503/);
  await assert.rejects(githubApi('jobs', undefined, request, wait), /HTTP 401/);
  await assert.rejects(githubApi('check-runs', {}, request, wait), /HTTP 503/);
  assert.equal(statuses.length, 0);
});

test('reconcile renamed Roam scenarios and retire only confirmed offline replacements', async () => {
  const checks = new Map();
  const writes = [];
  const api = async (path, body) => {
    writes.push({ path, body });
    return { id: path === 'check-runs' ? writes.length : Number(path.split('/')[1]) };
  };
  const jobs = ['Local + Live E2E (pi-memory)', 'Local E2E (pi-dingtalk)', 'Local E2E (pi-security)']
    .map((label, id) => ({ name: 'roam / ' + label, id, conclusion: 'failure' }));
  await syncChecks(jobs, checks, api, 'sha', 'run');
  const live = [{ name: 'roam / Live E2E (pi-memory)', id: 4, conclusion: 'success' }];
  await syncChecks(live, checks, api, 'sha', 'run');
  assert.equal(writes[3].path, 'check-runs/1');
  assert.equal(writes[3].body.name, 'Roam / Live E2E (pi-memory)');
  assert.equal(writes.length, 4);
  await syncChecks(live, checks, api, 'sha', 'run', ['pi-memory', 'pi-dingtalk']);
  assert.equal(writes.length, 5);
  assert.equal(writes[4].path, 'check-runs/2');
  assert.equal(writes[4].body.conclusion, 'skipped');
});
