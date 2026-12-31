import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// Only mirror test jobs. The separate report job owns both required gate statuses.
export async function syncChecks(jobs, checks, api, sha, runUrl) {
  for (const job of jobs) {
    const match = /^(cli|roam) \/ (Pi runtime smoke \(Stage B\)|Browserless Cloud session lifecycle|(?:Extension|Live|Local|Local \+ Live) E2E \(pi-[a-z0-9-]+\))$/.exec(job.name);
    if (!match) continue;
    const previous = checks.get(job.id);
    if (!previous && job.conclusion === 'skipped') continue;
    const status = job.conclusion ? 'completed' : job.status === 'in_progress' ? 'in_progress' : 'queued';
    if (previous?.status === status) continue;
    const body = { status };
    if (job.started_at) body.started_at = job.started_at;
    if (job.conclusion) {
      body.conclusion = job.conclusion;
      if (job.completed_at) body.completed_at = job.completed_at;
    }
    if (previous) {
      await api('check-runs/' + previous.id, body);
      previous.status = status;
    } else {
      const host = match[1] === 'cli' ? 'CLI' : 'Roam';
      const label = match[2].replace(/^Extension /, match[2].startsWith('Extension E2E (pi-video-gen-') ? 'Local ' : 'Live ');
      const { id } = await api('check-runs', {
        ...body, head_sha: sha, name: host + ' / ' + label, details_url: runUrl + '/job/' + job.id,
      });
      checks.set(job.id, { id, status });
    }
  }
}

async function api(path, body) {
  const response = await fetch(process.env.GITHUB_API_URL + '/repos/' + process.env.GITHUB_REPOSITORY + '/' + path, {
    method: !body ? 'GET' : path === 'check-runs' ? 'POST' : 'PATCH',
    headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error('GitHub ' + path + ' HTTP ' + response.status);
  return response.json();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, SHA } = process.env;
  const runUrl = GITHUB_SERVER_URL + '/' + GITHUB_REPOSITORY + '/actions/runs/' + GITHUB_RUN_ID;
  const checks = new Map();
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
  try {
    // The report job depends on both suites, never on this observer.
    while (!stop.signal.aborted) {
      const jobs = [];
      for (let page = 1; ; page++) {
        const result = await api('actions/runs/' + GITHUB_RUN_ID + '/jobs?per_page=100&page=' + page);
        jobs.push(...result.jobs);
        if (jobs.length >= result.total_count || !result.jobs.length) break;
      }
      await syncChecks(jobs, checks, api, SHA, runUrl);
      if (jobs.some(job => job.name === 'report' && job.status === 'completed')) break;
      await delay(15000, undefined, { signal: stop.signal });
    }
  } finally {
    for (const check of checks.values()) {
      if (check.status !== 'completed')
        await api('check-runs/' + check.id, { status: 'completed', conclusion: 'cancelled' });
    }
  }
}
