// Build both roam/dist directories first. Run with node --test tests/roam-media.check.mjs.
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdtemp,
  symlink,
  realpath,
  readFile,
  writeFile,
  mkdir,
  rm,
  readdir,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { bootstrap, program as image } from '../packages/pi-image-gen/roam/dist/program.ts';
import { program as video } from '../packages/pi-video-gen/roam/dist/program.ts';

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
  let hold, submitted;
  let submissions = 0;
  let failDownload = true;
  let firstFrame, cancelChild;
  let cancelled = false;
  const server = createServer(async (req, res) => {
    const json = (data) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(data));
    };
    if (req.url.endsWith('/video-synthesis')) return json({ output: { task_id: 'test-cancel' } });
    if (req.url === '/api/v1/tasks/test-cancel') {
      cancelChild.stdin.end();
      return json({ output: { task_status: 'RUNNING' } });
    }
    if (req.url === '/api/v1/tasks/test-cancel/cancel') {
      cancelled = true;
      return json({});
    }
    if (req.url === '/v1/images')
      return json({ data: [{ b64_json: 'data:image/jpeg;base64,' + photo.toString('base64') }] });
    if (req.url === '/v1/images/generations')
      return json({ data: [{ b64_json: photo.toString('base64') }] });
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
  async function run(program, args, cancel = false) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', bootstrap], {
      cwd,
      env: { HOME: cwd, PATH: process.env.PATH, PI_AGENT_HOME: agent, PI_CODING_AGENT_DIR: agent },
      timeout: 15000,
    });
    const done = once(child, 'close');
    if (cancel) cancelChild = child;
    child.stdin.write(JSON.stringify([program, args]) + '\n');
    let output = '';
    for await (const chunk of child.stdout) output += chunk;
    assert.equal((await done)[0], 0);
    return JSON.parse(output);
  }
  assert.match(
    (await run(image, { prompt: 'test', outputDir: '../outside' })).error,
    /image_generate_failed/,
  );
  const invalidQuality = await run(image, { prompt: 'sea', quality: 'bogus' });
  assert.match(invalidQuality.error, /Unsupported quality/);
  const result = await run(image, { prompt: 'sea', filename: 'hero (final)' });
  assert.equal(result.error, undefined);
  assert.equal(result.data.images[0].path, join(await realpath(cwd), 'art', 'hero_(final).jpg'));
  assert.equal(result.data.totalImages, 1);
  assert.deepEqual(await readFile(result.data.images[0].path), photo);
  const failed = await run(video, {
    action: 'video_generate',
    args: { firstFrame: 'art/hero_(final).jpg', prompt: { visuals: 'sea', action: 'waves roll' } },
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
  const [id] = await readdir(jobs);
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
  delete settings['pi-video-gen'].rateLimit;
  settings['pi-image-gen'] = {
    defaultModel: 'seedream',
    providers: { ark: { apiKey: 'test', baseUrl: base + '/v1' } },
  };
  await writeFile(join(agent, 'settings.json'), JSON.stringify(settings));
  for (const option of [{ n: 4 }, { quality: 'high' }]) {
    const rejected = await run(image, { prompt: 'sea', ...option });
    assert.match(rejected.error, /does not support .*No request was sent/);
  }
  settings['pi-image-gen'].defaultModel = 'studio/vendor/art';
  await writeFile(join(agent, 'settings.json'), JSON.stringify(settings));
  const dir = join(cwd, '.video-gen', 'parallel');
  await mkdir(dir);
  const spec = join(dir, 'render-input.json');
  await writeFile(
    spec,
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
  const first = run(video, render);
  try {
    await Promise.race([submitted.promise, first.then((r) => assert.fail(JSON.stringify(r)))]);
    // Recover through the actual CLI command while the Roam worker awaits a paid submit.
    const manifest = join(dir, 'manifest.json');
    const before = await readFile(manifest, 'utf8');
    const entry = new URL('../packages/pi-video-gen/dist/index.js', import.meta.url);
    const notification = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import register from ${JSON.stringify(entry.href)};
      let command;
      register({ on() {}, registerCommand(name, c) { if (name === 'video-gen') command = c; } });
      await command.handler('recover parallel a adopt other-task', {
        cwd: process.cwd(), ui: { notify: message => console.log(message) },
      });
    `], { cwd, env: { ...process.env, HOME: cwd, PI_AGENT_HOME: agent, PI_CODING_AGENT_DIR: agent }, encoding: 'utf8' });
    assert.match(notification, /already running/);
    assert.equal(await readFile(manifest, 'utf8'), before);
    const second = await run(video, render);
    assert.match(second.data.message, /lock|running/);
    assert.equal(submissions, 2);
  } finally {
    hold.resolve();
    await first;
  }
  assert.equal((await first).data.state, 'done');
  const release = join(agent, 'install', 'releases', 'test');
  await mkdir(release, { recursive: true });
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
  const registry = await run(image, {
    prompt: 'sea',
    filename: 'registry',
    outputDir: '  ',
  });
  assert.equal(registry.error, undefined);
  assert.equal(registry.data.provider, 'studio');
  assert.deepEqual(await readFile(join(cwd, '.pi', 'images', 'registry.jpg')), photo);

  settings['pi-video-gen'] = {
    defaultModel: 'happyhorse-1.1',
    providers: { dashscope: { apiKey: 'test', baseUrl: base } },
  };
  await writeFile(join(agent, 'settings.json'), JSON.stringify(settings));
  const stopped = await run(
    video,
    {
      action: 'video_generate',
      args: { firstFrame: 'art/hero_(final).jpg', prompt: { visuals: 'sea', action: 'waves' } },
    },
    true,
  );
  assert.match(stopped.data.message, /test-cancel was cancelled/);
  assert.equal(cancelled, true);
});
