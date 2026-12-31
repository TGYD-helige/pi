import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

async function list(api, path, key) {
  const rows = [];
  for (let page = 1; ; page++) {
    const result = await api(path + '&per_page=100&page=' + page);
    rows.push(...result[key]);
    if (rows.length >= result.total_count || !result[key].length) return rows;
  }
}

// Job IDs change on retry. Match the same logical check within this dispatch only.
export async function loadChecks(api, sha, runUrl) {
  const checks = await list(api, 'commits/' + sha + '/check-runs?filter=all', 'check_runs');
  return new Map(checks.filter(check => check.external_id === runUrl).map(check => [check.name, check]));
}

// Only mirror test jobs. The separate report job owns both required gate statuses.
export async function syncChecks(jobs, checks, api, sha, runUrl) {
  const failures = [];
  for (const job of jobs) {
    const match = /^(cli|roam) \/ (Pi runtime smoke \(Stage B\)|Browserless Cloud session lifecycle|(?:Extension|Live|Local|Local \+ Live) E2E \(pi-[a-z0-9-]+\))$/.exec(job.name);
    if (!match) continue;
    const host = match[1] === 'cli' ? 'CLI' : 'Roam';
    const label = match[2].replace(/^Extension /, match[2].startsWith('Extension E2E (pi-video-gen-') ? 'Local ' : 'Live ');
    const name = host + ' / ' + label;
    const previous = checks.get(name);
    if (!previous && job.conclusion === 'skipped') continue;
    const status = job.conclusion ? 'completed' : job.status === 'in_progress' ? 'in_progress' : 'queued';
    const details_url = runUrl + '/job/' + job.id;
    if (previous?.status === status && previous.details_url === details_url &&
        (previous.conclusion ?? null) === (job.conclusion ?? null)) continue;
    const body = { status, details_url };
    if (job.started_at) body.started_at = job.started_at;
    if (job.conclusion) {
      body.conclusion = job.conclusion;
      if (job.completed_at) body.completed_at = job.completed_at;
    }
    try {
      const { id } = previous
        ? await api('check-runs/' + previous.id, body)
        : await api('check-runs', { ...body, head_sha: sha, name, external_id: runUrl });
      checks.set(name, { id, ...body });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Failed to publish reviewed checks');
}

export async function api(path, body, request = fetch, wait = delay) {
  // Only retry reads. A timed-out creation may already have published a check.
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await request(process.env.GITHUB_API_URL + '/repos/' + process.env.GITHUB_REPOSITORY + '/' + path, {
        method: !body ? 'GET' : path === 'check-runs' ? 'POST' : 'PATCH',
        headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      if (response.ok) return await response.json();
      throw Object.assign(Error('GitHub ' + path + ' HTTP ' + response.status), { status: response.status });
    } catch (error) {
      if (body || attempt >= 2 || (error.status && error.status < 500 && error.status !== 429)) throw error;
      await wait(1000 * (attempt + 1));
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, SHA } = process.env;
  const runUrl = GITHUB_SERVER_URL + '/' + GITHUB_REPOSITORY + '/actions/runs/' + GITHUB_RUN_ID;
  const checks = await loadChecks(api, SHA, runUrl);
  const deadline = Date.now() + 55 * 60_000;
  // The dependent reconcile job takes over when polling stops, including on failed-job reruns.
  for (;;) {
    const jobs = await list(api, 'actions/runs/' + GITHUB_RUN_ID + '/jobs?filter=latest', 'jobs');
    await syncChecks(jobs, checks, api, SHA, runUrl);
    if (process.env.GITHUB_JOB === 'reconcile' || Date.now() >= deadline ||
        jobs.some(job => job.name === 'report' && job.status === 'completed')) break;
    await delay(15000);
  }
}
