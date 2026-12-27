// From the repository root with workspace and Video Studio dependencies installed:
// pnpm build
// node packages/pi-image-gen/roam/build.mjs
// pnpm --dir packages/pi-video-gen/roam run build
// node --test tests/roam-media.check.mjs
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  cp,
  mkdtemp,
  symlink,
  realpath,
  rename,
  readdir,
  readFile,
  writeFile,
  mkdir,
  rm,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { bootstrap as imageBootstrap, program as image } from '../packages/pi-image-gen/roam/dist/program.ts';
import { bootstrap, program as video } from '../packages/pi-video-gen/roam/dist/program.ts';

test('a renderer with unconfirmed cleanup keeps its job locked after GC', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-video-gen-lock-'));
  try {
    const entry = new URL('../packages/pi-video-gen/dist/jobs/store.js', import.meta.url);
    execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { ActiveJobs } from ${JSON.stringify(entry.href)};
      const jobs = new ActiveJobs(process.cwd());
      function abandon() { jobs.acquire(process.cwd()); }
      abandon();
      for (let i = 0; i < 5; i++) {
        global.gc();
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.throws(() => jobs.acquire(process.cwd()), /already running/);
    `], { cwd: dir, timeout: 10000 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Roam session programs preserve the image as the first video frame', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-media-roam-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const agent = join(cwd, '.pi', 'agent');
  await mkdir(agent, { recursive: true });
  const photo = await readFile(
    new URL('../packages/pi-video-gen/roam/assets/0.jpg', import.meta.url),
  );
  const movie = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=size=64x64:duration=1',
    '-c:v',
    'mpeg4',
    '-f',
    'mp4',
    '-movflags',
    'frag_keyframe+empty_moov',
    'pipe:1',
  ]);
  let imageRequests = 0;
  let cancelManaged = false;
  let hold, submitted;
  let submissions = 0;
  let failDownload = true;
  let firstFrame, cancelChild;
  let cancelled = false;
  let expire = true;
  let dashscopeSubmissions = 0;
  const server = createServer(async (req, res) => {
    const json = (data) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(data));
    };
    if (req.url.endsWith('/video-synthesis')) {
      dashscopeSubmissions++;
      return json({ output: { task_id: expire ? 'test-expiry' : 'test-cancel' } });
    }
    if (req.url === '/api/v1/tasks/test-expiry') {
      if (!expire) return json({ output: { task_status: 'SUCCEEDED', video_url: base + '/clip.mp4' } });
      cancelChild.stdin.end('timeout\n');
      return json({ output: { task_status: 'RUNNING' } });
    }
    if (req.url === '/api/v1/tasks/test-cancel') {
      cancelChild.stdin.end();
      return json({ output: { task_status: 'RUNNING' } });
    }
    if (req.url.endsWith('/cancel')) {
      cancelled = true;
      return json({});
    }
    if (req.url === '/v1/images' && cancelManaged) {
      cancelChild.stdin.end();
      return;
    }
    if (req.url === '/v1/images')
      return json({ data: [{ b64_json: 'data:image/jpeg;base64,' + photo.toString('base64') }] });
    if (req.url.startsWith('/v1/')) imageRequests++;
    if (req.url === '/v1/images/generations') {
      let body = '';
      for await (const part of req) body += part;
      if (JSON.parse(body).prompt === 'limited') return res.writeHead(429).end('Slow down');
      return json({ data: [{ b64_json: photo.toString('base64') }] });
    }
    if (req.url === '/api/v3/contents/generations/tasks') {
      submissions++;
      let body = '';
      for await (const part of req) body += part;
      firstFrame = JSON.parse(body).content.find((item) => item.type === 'image_url')?.image_url
        .url;
      submitted?.resolve();
      await hold?.promise;
      return json({ id: 'test-job' });
    }
    if (req.url === '/api/v3/contents/generations/tasks/test-job')
      return json({ status: 'succeeded', content: { video_url: base + '/clip.mp4' } });
    if (req.url === '/clip.mp4') {
      if (failDownload) {
        res.writeHead(403).end();
        return;
      }
      res.setHeader('content-type', 'video/mp4');
      return res.end(movie);
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  await writeFile(
    join(agent, 'settings.json'),
    JSON.stringify({
      'pi-image-gen': {
        outputDir: 'art',
        defaultModel: 'gpt-image-2',
        providers: { openai: { baseUrl: base + '/v1', apiKey: 'test' } },
      },
      'pi-video-gen': {
        rateLimit: { maxRequestsPerDay: 1 },
        defaultModel: 'doubao-seedance-2-0-260128',
        providers: { ark: { baseUrl: base + '/api/v3', apiKey: 'test' } },
      },
    }),
  );
  async function run(program, args, cancel = false, env = {}, catalog = []) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', program === image ? imageBootstrap : bootstrap], {
      cwd,
      env: { HOME: cwd, PATH: process.env.PATH, PI_AGENT_HOME: agent, PI_CODING_AGENT_DIR: agent, ...env },
      timeout: 15000,
    });
    const done = once(child, 'close');
    if (cancel) cancelChild = child;
    child.stdin.write(JSON.stringify([program, args, typeof catalog === 'function' ? 'lazy' : catalog]) + '\n');
    let output = '';
    for await (const chunk of child.stdout) {
      if (chunk.toString() === '?' && typeof catalog === 'function') {
        child.stdin.write(JSON.stringify(catalog()) + '\n');
      } else output += chunk;
    }
    assert.equal((await done)[0], 0);
    return JSON.parse(output);
  }
  await mkdir(join(cwd, 'gallery'));
  await symlink('gallery', join(cwd, 'configured-link'), 'dir');
  const settingsFile = join(agent, 'settings.json');
  const initialSettings = await readFile(settingsFile, 'utf8');
  const linked = JSON.parse(initialSettings);
  linked['pi-image-gen'].outputDir = 'configured-link';
  await writeFile(settingsFile, JSON.stringify(linked));
  const configured = await run(image, { prompt: 'sea', filename: 'linked' });
  assert.equal(configured.data.totalImages, 1);
  assert.deepEqual(await readFile(join(cwd, 'gallery/linked.jpg')), photo);
  const explicit = await run(image, { prompt: 'sea', outputDir: 'configured-link' });
  assert.ok(explicit.data.error);
  await writeFile(settingsFile, initialSettings);
  const limited = await run(image, { prompt: 'limited' });
  assert.equal(limited.data?.error.code, 'http_error');
  assert.equal(limited.data.errorCategory, 'http_error');
  assert.equal(limited.data.httpStatus, 429);
  assert.equal(limited.data.error.cause.message, 'Slow down');
  assert.match(limited.data.message, /^\[http_error\].*429/);
  const outside = await run(image, { prompt: 'test', outputDir: '../outside' });
  assert.equal(outside.data.error.code, 'image_generate_failed');
  const invalidQuality = await run(image, { prompt: 'sea', quality: 'bogus' });
  assert.match(invalidQuality.data.error.message, /Unsupported quality/);
  const result = await run(image, { prompt: 'sea', filename: 'hero (final)' });
  assert.equal(result.error, undefined);
  assert.equal(result.data.images[0].path, join(await realpath(cwd), 'art', 'hero_(final).jpg'));
  assert.equal(result.data.totalImages, 1);
  assert.deepEqual(await readFile(result.data.images[0].path), photo);
  const selected = createHash('sha256').update(photo).digest('hex');
  const draft = { firstFrame: 'art/hero_(final).jpg', firstFrameSha256: selected, prompt: { visuals: 'sea', action: 'waves roll' } };
  // A stale client can still send the former Roam-only field. Never silently submit
  // a text-only job to a provider that ignores general image references.
  const unsupported = await run(video, {
    action: 'video_generate',
    args: { style: 'cinematic', prompt: { ...draft.prompt, scene: 'beach' }, referenceImages: [draft.firstFrame] },
  });
  assert.equal(submissions, 0);
  assert.match(unsupported.data.error.message, /referenceImages/);
  await writeFile(result.data.images[0].path, Buffer.concat([photo, Buffer.from('changed')]));
  const beforeEdit = imageRequests;
  const edit = await run(image, { prompt: 'edit', image: [draft.firstFrame], imageSha256: selected });
  assert.match(edit.data.error.message, /reference image changed/i);
  assert.equal(imageRequests, beforeEdit);
  const stale = await run(video, { action: 'video_generate', args: draft });
  assert.match(stale.data.message, /first frame changed/i);
  assert.equal(submissions, 0);
  await writeFile(result.data.images[0].path, photo);
  const failed = await run(video, {
    action: 'video_generate',
    args: draft,
  });
  assert.equal(failed.data?.state, 'polling_stopped');
  assert.equal(failed.data.taskId, 'test-job');
  assert.ok(failed.data.error.code);
  assert.ok(failed.data.jobId);
  failDownload = false;
  const clip = await run(video, { action: 'video_generate', args: { jobId: failed.data.jobId } });
  assert.equal(clip.data.state, 'done');
  assert.equal(submissions, 1);
  assert.equal(firstFrame?.split(',')[1] === photo.toString('base64'), true);
  const jobs = join(cwd, '.video-gen', 'single');
  const id = failed.data.jobId;
  assert.equal(clip.data.jobId, id);
  const blocked = await run(video, {
    action: 'video_generate',
    args: { firstFrame: 'art/hero_(final).jpg', prompt: { visuals: 'sea', action: 'waves' } },
  });
  assert.match(blocked.data.message, /limit/i);
  assert.equal(submissions, 1);
  assert.deepEqual(await readFile(join(jobs, id, 'assets', 'first_frame.jpg')), photo);
  assert.deepEqual(await readFile(join(jobs, id, 'video.mp4')), movie);

  const settings = JSON.parse(await readFile(join(agent, 'settings.json'), 'utf8'));
  const copiedRoot = join(cwd, 'copied-jobs');
  await cp(join(cwd, '.video-gen'), copiedRoot, { recursive: true });
  settings['pi-video-gen'].outputDir = copiedRoot;
  await writeFile(settingsFile, JSON.stringify(settings));
  const copiedClip = join(copiedRoot, 'single', id, 'video.mp4');
  const resume = { action: 'video_generate', args: { jobId: id } };
  const cached = await run(video, resume);
  assert.equal(cached.data.videoPath, await realpath(copiedClip));
  await writeFile(copiedClip, '');
  const repaired = await run(video, resume);
  assert.equal(repaired.data.taskId, 'test-job');
  assert.equal(repaired.data.videoPath, await realpath(copiedClip));
  assert.deepEqual(await readFile(copiedClip), movie);
  assert.equal(submissions, 1);
  delete settings['pi-video-gen'].outputDir;
  delete settings['pi-video-gen'].rateLimit;
  settings['pi-image-gen'] = {
    defaultModel: 'seedream',
    providers: { ark: { apiKey: 'test', baseUrl: base + '/v1' } },
  };
  await writeFile(join(agent, 'settings.json'), JSON.stringify(settings));
  for (const option of [{ n: 4 }, { quality: 'high' }]) {
    const rejected = await run(image, { prompt: 'sea', ...option });
    assert.match(rejected.data.error.message, /does not support .*No request was sent/);
  }
  const beforeInvalid = imageRequests;
  settings['pi-image-gen'] = {
    defaultModel: 'nano-banana-3',
    providers: { gemini: { apiKey: 'test', baseUrl: base + '/v1' } },
  };
  await writeFile(join(agent, 'settings.json'), JSON.stringify(settings));
  for (const key of ['aspectRatio', 'imageSize']) {
    const invalid = await run(image, { prompt: 'sea', [key]: 'bogus' });
    assert.match(invalid.data.error.message, new RegExp('Unsupported ' + key));
  }
  assert.equal(imageRequests, beforeInvalid);
  settings['pi-image-gen'].defaultModel = 'studio/vendor/art';
  await writeFile(join(agent, 'settings.json'), JSON.stringify(settings));
  const outsideDir = await mkdtemp(join(tmpdir(), 'pi-video-gen-outside-'));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  const external = join(outsideDir, 'clip.mp4');
  await writeFile(external, movie);
  await symlink(outsideDir, join(cwd, 'linked-dir'), 'junction');
  await writeFile(join(cwd, 'local.mp4'), movie);
  const restricted = join(cwd, '.video-gen', 'restricted');
  await mkdir(restricted);
  const renderSpecPath = join(restricted, 'render-input.json');
  const composeSpecPath = join(restricted, 'compose-input.json');
  for (const kind of ['render', 'compose']) {
    const name = kind + '-input.json';
    const externalSpec = join(outsideDir, name);
    const linkedSpec = join(restricted, name);
    await writeFile(externalSpec, JSON.stringify({
      shots: [{ id: 'private-marker', videoPath: '' }],
      clips: [{}, {}], output: { mode: 'private-marker' },
    }));
    await symlink(externalSpec, linkedSpec);
    for (const path of [externalSpec, linkedSpec]) {
      const rejected = await run(video, { action: 'video_' + kind, args: { [kind + 'SpecPath']: path } });
      assert.doesNotMatch(JSON.stringify(rejected.data), /private-marker/);
      assert.match(rejected.data.error.message, /must live under/);
    }
    await rm(linkedSpec);
  }
  settings['pi-video-gen'].outputDir = 'linked-dir/jobs';
  await writeFile(settingsFile, JSON.stringify(settings));
  const redirected = join(outsideDir, 'jobs', 'redirected');
  await mkdir(redirected, { recursive: true });
  const redirectedSpec = join(redirected, 'render-input.json');
  await writeFile(redirectedSpec, JSON.stringify({ shots: [{ id: 'private-marker', videoPath: '' }] }));
  const redirectedResult = await run(video, { action: 'video_render', args: { renderSpecPath: redirectedSpec } });
  assert.doesNotMatch(JSON.stringify(redirectedResult.data), /private-marker/);
  assert.match(redirectedResult.data.message, /Unsafe job directory/);
  settings['pi-video-gen'].outputDir = 'gallery/jobs';
  await writeFile(settingsFile, JSON.stringify(settings));
  const nestedDir = join(cwd, 'gallery', 'jobs', 'nested');
  await mkdir(nestedDir, { recursive: true });
  const nestedSpec = join(nestedDir, 'render-input.json');
  await writeFile(nestedSpec, JSON.stringify({ shots: [{ id: 'local', videoPath: 'local.mp4' }] }));
  const nested = await run(video, { action: 'video_render', args: { renderSpecPath: nestedSpec } });
  assert.equal(nested.data.error, undefined, nested.data.message);
  assert.equal(nested.data.state, 'done');
  assert.equal(nested.data.jobId, 'nested');
  const nestedOutput = join(nestedDir, 'final_video.mp4');
  assert.equal(nested.data.finalVideoPath, await realpath(nestedOutput));
  assert.ok((await readFile(nestedOutput)).length > 0);
  delete settings['pi-video-gen'].outputDir;
  await writeFile(settingsFile, JSON.stringify(settings));
  const beforeClipCheck = submissions;
  for (const videoPath of [external, 'linked-dir/clip.mp4']) {
    await writeFile(renderSpecPath, JSON.stringify({
      shots: [
        { id: 'local', videoPath },
        { id: 'paid', firstFramePath: 'art/hero_(final).jpg', prompt: { visuals: 'sea', action: 'waves' } },
      ],
    }));
    const denied = await run(video, { action: 'video_render', args: { renderSpecPath } });
    assert.equal(submissions, beforeClipCheck);
    assert.match(denied.data.message, /inside the approved project directory/);
    await writeFile(composeSpecPath, JSON.stringify({
      clips: [{ id: 'a', path: 'local.mp4' }, { id: 'b', path: videoPath }],
    }));
    const concat = await run(video, { action: 'video_compose', args: { composeSpecPath } });
    assert.match(concat.data.message, /inside the approved project directory/);
    assert.deepEqual((await readdir(restricted)).sort(), ['compose-input.json', 'render-input.json']);
  }
  await writeFile(renderSpecPath, JSON.stringify({
    shots: [{ id: 'local', videoPath: 'local.mp4' }],
    assembly: {
      type: 'timeline',
      timeline: { bgm: external, segments: [{ id: 's1', shotId: 'local', durationSec: 1 }] },
    },
  }));
  const soundtrack = await run(video, { action: 'video_render', args: { renderSpecPath } });
  assert.match(soundtrack.data.message, /inside the approved project directory/);
  assert.deepEqual((await readdir(restricted)).sort(), ['compose-input.json', 'render-input.json']);
  await writeFile(renderSpecPath, JSON.stringify({ shots: [{ id: 'local', videoPath: 'local.mp4' }] }));
  const local = await run(video, { action: 'video_render', args: { renderSpecPath } });
  assert.ok(local.data.finalVideoPath, local.data.message);
  assert.deepEqual(await readFile(join(restricted, 'shots', 'local', 'video.mp4')), movie);

  const dir = join(cwd, '.video-gen', 'campaign', 'parallel');
  await mkdir(dir, { recursive: true });
  const spec = join(dir, 'render-input.json');
  const sharedSpec = join(cwd, '.video-gen', 'templates', 'promo.json');
  await mkdir(join(cwd, '.video-gen', 'templates'));
  await symlink(sharedSpec, spec);
  await writeFile(
    sharedSpec,
    JSON.stringify({
      shots: [
        {
          id: 'a',
          firstFramePath: 'art/hero_(final).jpg',
          prompt: { visuals: 'sea', action: 'waves' },
        },
      ],
    }),
  );
  const render = { action: 'video_render', args: { renderSpecPath: spec } };
  hold = Promise.withResolvers();
  submitted = Promise.withResolvers();
  const manifest = join(dir, 'manifest.json');
  const first = run(video, render);
  try {
    await Promise.race([submitted.promise, first.then((r) => assert.fail(JSON.stringify(r)))]);
    // Recover through the actual CLI command while the Roam worker awaits a paid submit.
    const before = await readFile(manifest, 'utf8');
    const entry = new URL('../packages/pi-video-gen/dist/index.js', import.meta.url);
    const notification = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import register from ${JSON.stringify(entry.href)};
      let command;
      register({ on() {}, registerCommand(name, c) { if (name === 'video-gen') command = c; } });
      await command.handler('recover campaign/parallel a adopt other-task', {
        cwd: process.cwd(), ui: { notify: message => console.log(message) },
      });
    `], { cwd, env: { ...process.env, HOME: cwd, PI_AGENT_HOME: agent, PI_CODING_AGENT_DIR: agent }, encoding: 'utf8' });
    assert.match(notification, /already running/);
    assert.equal(await readFile(manifest, 'utf8'), before);
    const second = await run(video, render);
    assert.match(second.data.message, /lock|running/);
    assert.equal(second.data.jobId, 'parallel');
    assert.equal(second.data.recoveryPath, 'campaign/parallel');
    assert.equal(submissions, 2);
  } finally {
    hold.resolve();
    await first;
  }
  assert.equal((await first).data.state, 'done');
  const job = JSON.parse(await readFile(manifest, 'utf8'));
  job.shots.a = { state: 'ambiguous', cancelled: true, attempt: 1 };
  const stoppedJob = JSON.stringify(job);
  await writeFile(manifest, stoppedJob);
  const recover = (args) => run(video, { action: 'video_gen', args: { args } });
  const status = await recover('recover campaign/parallel');
  assert.match(status.data.message, /a: cancelled/);
  for (const args of [
    'recover campaign/parallel a reset',
    'recover campaign/parallel a adopt remote-task',
    'recover parallel adopt remote-task',
  ]) {
    const denied = await recover(args);
    assert.equal(await readFile(manifest, 'utf8'), stoppedJob);
    assert.match(denied.data.error.message, /read-only/);
  }
  assert.equal(submissions, 2);
  // A matching job ID in a different directory does not authorize its recovery handles.
  const otherJob = join(cwd, '.video-gen', 'other', 'parallel');
  await mkdir(otherJob, { recursive: true });
  await symlink(join(dir, 'manifest.json'), join(otherJob, 'manifest.json'));
  const missingSpec = join(otherJob, 'render-input.json');
  const linkedRecovery = await run(video, { action: 'video_render', args: { renderSpecPath: missingSpec } });
  assert.ok(linkedRecovery.data.error);
  assert.equal(linkedRecovery.data.shots, undefined);
  assert.equal(linkedRecovery.data.jobId, undefined);
  const release = join(agent, 'install', 'releases', 'test');
  await mkdir(release, { recursive: true });
  await writeFile(join(agent, 'install', 'current-version'), 'removed');
  const catalogFailure = {
    error: { code: 'image_catalog_failed', message: 'Cannot list Roam image models.' },
    errorCategory: 'image_catalog_failed',
    message: '[image_catalog_failed] Cannot list Roam image models.',
  };
  const gateway = { api: 'openai', apiKey: 'test', baseUrl: base + '/v1' };
  for (const config of [
    { defaultModel: 'my-sd/sd-3-large', customProviders: { 'my-sd': gateway } },
    { defaultModel: 'openai/gpt-image-2', providers: { openai: gateway } },
    { defaultModel: 'alias/art', customProviders: { other: { ...gateway, models: [{ id: 'art', alias: 'alias/art' }] } } },
  ]) {
    await writeFile(join(agent, 'settings.json'), JSON.stringify({ ...settings, 'pi-image-gen': config }));
    const direct = await run(image, { prompt: 'sea' }, false, {}, catalogFailure);
    assert.equal(direct.error, undefined);
    assert.equal(direct.data.totalImages, 1);
  }
  await writeFile(join(agent, 'settings.json'), JSON.stringify(settings));
  await writeFile(join(agent, 'install', 'current-version'), 'test');
  await symlink(
    fileURLToPath(new URL('../packages/pi-image-gen/node_modules', import.meta.url)),
    join(release, 'node_modules'),
    'junction',
  );
  await writeFile(
    join(agent, 'models.json'),
    JSON.stringify({
      providers: {
        studio: {
          baseUrl: base + '/v1',
          apiKey: 'test',
          models: [
            { type: 'image', api: 'openrouter-images', id: 'vendor/art', input: ['text', 'image'] },
          ],
        },
      },
    }),
  );
  // Changing the data home must not switch a registry model to a catch-all provider.
  settings['pi-image-gen'].customProviders = { fallback: gateway };
  await writeFile(settingsFile, JSON.stringify(settings));
  const dataHome = join(cwd, 'separate-data');
  const duplicate = [{ provider: 'studio', id: 'vendor/art', api: 'native-only', input: ['text'] }];
  const collision = await run(image, { command: 'list' }, false, {}, duplicate);
  assert.match(collision.data.message, /Pi registry studio \[openrouter-images\]/);
  const preferred = await run(image, { prompt: 'sea', filename: 'preferred' }, false, {}, () => assert.fail('Managed route queried Roam'));
  assert.deepEqual(await readFile(preferred.data.images[0].path), photo);

  // Exercise the environment-only provider without allowing external traffic.
  await writeFile(settingsFile, JSON.stringify({ 'pi-image-gen': { defaultModel: 'openai/gpt-image-2' } }));
  await writeFile(join(cwd, 'loopback.mjs'), `
    const request = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      if (String(url) !== 'https://api.openai.com/v1/images/generations') throw Error('Unexpected endpoint');
      return request(${JSON.stringify(base + '/v1/images/generations')}, options);
    };
  `);
  const sameName = [{ provider: 'openai', id: 'gpt-image-2', api: 'native-only', input: ['text'] }];
  const route = await run(image, { command: 'list' }, false, { OPENAI_API_KEY: 'test' }, sameName);
  assert.doesNotMatch(route.data.message, /native-only/);
  const builtin = await run(image, { prompt: 'sea', filename: 'builtin' }, false, {
    OPENAI_API_KEY: 'test',
    NODE_OPTIONS: '--import=./loopback.mjs',
  }, sameName);
  assert.equal(builtin.data.provider, 'openai', builtin.data.message);
  assert.deepEqual(await readFile(builtin.data.images[0].path), photo);
  await writeFile(settingsFile, JSON.stringify(settings));
  const beforeRegistry = imageRequests;
  const recovered = await run(image, { prompt: 'sea', filename: 'recovered' }, false, {}, catalogFailure);
  assert.equal(recovered.data.provider, 'studio', recovered.data.message);
  assert.deepEqual(await readFile(join(cwd, '.pi', 'images', 'recovered.jpg')), photo);
  cancelManaged = true;
  const stoppedImage = await run(image, { prompt: 'sea' }, true, {}, catalogFailure);
  cancelManaged = false;
  assert.match(stoppedImage.data.error.message, /cancelled/);
  const listed = await run(image, { command: 'list' }, false, {}, catalogFailure);
  assert.match(listed.data.message, /routes to: Pi registry studio/);
  settings['pi-image-gen'].defaultModel = 'studio/vendor/missing';
  await writeFile(settingsFile, JSON.stringify(settings));
  const routed = await run(image, { prompt: 'sea' }, false, {}, [{ ...duplicate[0], id: 'vendor/missing' }]);
  assert.equal(routed.data.provider, 'fallback (custom)');
  assert.deepEqual(await readFile(routed.data.images[0].path), photo);
  delete settings['pi-image-gen'].customProviders;
  await writeFile(settingsFile, JSON.stringify(settings));
  const native = await run(image, { command: 'list' }, false, {}, () => [{ ...duplicate[0], id: 'vendor/missing' }]);
  assert.match(native.data.message, /Pi registry studio \[native-only\]/);
  const unavailable = await run(image, { prompt: 'sea' }, false, {}, catalogFailure);
  assert.deepEqual(unavailable.data, catalogFailure);
  assert.equal(imageRequests, beforeRegistry + 1);
  settings['pi-image-gen'].customProviders = { fallback: gateway };
  settings['pi-image-gen'].defaultModel = 'studio/vendor/art';
  await writeFile(settingsFile, JSON.stringify(settings));
  const managed = await run(image, { prompt: 'sea' }, false, { PI_AGENT_HOME: dataHome });
  assert.equal(managed.data.provider, 'studio');
  assert.equal(imageRequests, beforeRegistry + 1, 'unexpected OpenAI fallback request');
  const customInstall = join(dataHome, 'install');
  await mkdir(dataHome, { recursive: true });
  await rename(join(agent, 'install'), customInstall);
  const relativeRoot = await run(image, { prompt: 'sea' }, false, {
    PI_MANAGED_INSTALL_ROOT: 'separate-data/install',
  });
  assert.match(relativeRoot.data.error?.message ?? '', /absolute.*PI_MANAGED_INSTALL_ROOT/);
  assert.equal(imageRequests, beforeRegistry + 1);
  const relocated = await run(image, { prompt: 'sea' }, false, { PI_AGENT_HOME: dataHome });
  assert.equal(relocated.data.provider, 'studio');
  await mkdir(join(agent, 'install'));
  await writeFile(join(agent, 'install', 'current-version'), '');
  const emptyVersion = await run(image, { prompt: 'sea' }, false, {
    PI_MANAGED_INSTALL_ROOT: join(agent, 'install'),
  });
  assert.ok(emptyVersion.data.error);
  const reload = await run(image, { command: 'reload' }, false, {
    PI_MANAGED_INSTALL_ROOT: join(agent, 'install'),
  }, catalogFailure);
  assert.equal(reload.data.message, 'pi-image-gen settings reloaded.');
  assert.equal(imageRequests, beforeRegistry + 1);
  const registry = await run(image, {
    prompt: 'sea',
    filename: 'registry',
    outputDir: '  ',
  }, false, { PI_MANAGED_INSTALL_ROOT: ' ' + customInstall + ' ' });
  assert.equal(registry.error, undefined);
  assert.equal(registry.data.provider, 'studio');
  assert.deepEqual(await readFile(join(cwd, '.pi', 'images', 'registry.jpg')), photo);

  settings['pi-video-gen'] = {
    defaultModel: 'happyhorse-1.1',
    providers: { dashscope: { apiKey: 'test', baseUrl: base } },
  };
  await writeFile(join(agent, 'settings.json'), JSON.stringify(settings));
  const request = {
    action: 'video_generate',
    args: { firstFrame: 'art/hero_(final).jpg', prompt: { visuals: 'sea', action: 'waves' } },
  };
  const expired = await run(video, request, true);
  assert.equal(cancelled, false);
  assert.equal(expired.data.state, 'polling_stopped');
  assert.equal(expired.data.taskId, 'test-expiry');
  expire = false;
  const resumed = await run(video, { action: 'video_generate', args: { jobId: expired.data.jobId } });
  assert.equal(resumed.data.taskId, 'test-expiry');
  assert.ok(resumed.data.videoPath);
  assert.equal(dashscopeSubmissions, 1);
  const stopped = await run(video, request, true);
  assert.match(stopped.data.message, /test-cancel was cancelled/);
  assert.equal(cancelled, true);
  const terminal = await run(video, { action: 'video_generate', args: { jobId: stopped.data.jobId } });
  assert.equal(terminal.data.state, 'failed');
  assert.doesNotMatch(terminal.data.message, /Do not resubmit/);
});
