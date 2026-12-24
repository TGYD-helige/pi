import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import videoGenExtension from '../index.js';
import { ActiveJobs, loadRenderJob, type RenderJobManifest, saveRenderJob } from '../jobs/store.js';
import type { RenderInput } from '../render.js';
import {
  compileCanvasToRenderSpec,
  createStarterCanvas,
  importJobToCanvas,
  validateCanvasDocument,
} from '../studio/schema.js';
import { type StudioServerHandle, startStudioServer } from '../studio/server.js';

describe('pi-video-gen studio', () => {
  const tempDirs: string[] = [];
  const servers: StudioServerHandle[] = [];

  beforeAll(() => {
    const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const studioHtml = join(pkgRoot, 'studio', 'index.html');
    if (!existsSync(studioHtml)) {
      execFileSync(process.execPath, [join(pkgRoot, 'scripts', 'build-roam-bundle.mjs')], {
        cwd: pkgRoot,
        stdio: 'pipe',
      });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'pi-video-gen-studio-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('schema & compiler', () => {
    it('compiles canvas DAG into RenderInput while reusing finished shots by videoPath', () => {
      const doc = createStarterCanvas('seedance-2.6');
      // Add a finished shot with local videoPath + a HyperFrames projectDir
      doc.nodes.push({
        id: 'vid-done',
        type: 'video',
        category: 'VIDEO · SHOT 02',
        meta: 'LOCAL CLIP',
        shotId: 'shot-02',
        status: 'done',
        videoPath: '/tmp/clip2.mp4',
        reuseExisting: true,
        x: 452,
        y: 320,
        w: 316,
        h: 178,
        inputs: [],
        outputs: [{ id: 'out-vid', y: 89 }],
      });
      const hf = doc.nodes.find((n) => n.type === 'hyperframes')!;
      hf.projectDir = '/tmp/hf-project';
      hf.entryPoint = 'index.html';

      const { spec, warnings } = compileCanvasToRenderSpec(doc);
      expect(warnings).toEqual([]);
      expect(spec.shots).toHaveLength(2);
      expect(spec.shots[0]!.id).toBe('shot-01');
      expect(spec.shots[0]!.prompt?.visuals).toBeTruthy();
      expect(spec.shots[1]).toEqual({ id: 'shot-02', videoPath: '/tmp/clip2.mp4' });
      expect(spec.assembly).toMatchObject({
        type: 'hyperframes',
        projectDir: '/tmp/hf-project',
        entryPoint: 'index.html',
      });
    });

    it('imports an existing render job manifest + spec into a studio canvas', () => {
      const renderSpec: RenderInput = {
        title: 'launch-film',
        aspectRatio: '16:9',
        style: 'cinematic 35mm',
        shots: [
          { id: 's1', prompt: { visuals: 'Wide desk', action: 'Slow push' }, durationSec: 4 },
          { id: 's2', prompt: { visuals: 'Macro dial', action: 'Orbit' }, durationSec: 4 },
        ],
        assembly: {
          type: 'remotion',
          projectDir: '/tmp/remotion-proj',
          compositionId: 'LaunchComp',
          durationSec: 8,
        },
      };
      const manifest: RenderJobManifest = {
        jobId: 'job-01',
        kind: 'render',
        state: 'failed',
        specFingerprint: 'fp-1',
        frameHashes: {},
        shots: {
          s1: { state: 'done', videoPath: '/tmp/s1.mp4' },
          s2: { state: 'ambiguous', attempt: 1 },
        },
        updatedAt: '2026-12-24T00:00:00.000Z',
      };

      const canvas = importJobToCanvas({ jobId: 'job-01', manifest, renderSpec });
      expect(canvas.jobId).toBe('job-01');
      expect(canvas.nodes.find((n) => n.id === 'vid-s1')?.status).toBe('done');
      expect(canvas.nodes.find((n) => n.id === 'vid-s2')?.status).toBe('ambiguous');
      const rem = canvas.nodes.find((n) => n.type === 'remotion');
      expect(rem?.compositionId).toBe('LaunchComp');
      expect(rem?.projectDir).toBe('/tmp/remotion-proj');
    });

    it('rejects malformed or duplicate-id canvas documents', () => {
      const doc = createStarterCanvas();
      doc.nodes.push({ ...doc.nodes[0]! });
      expect(() => validateCanvasDocument(doc)).toThrow(/Duplicate canvas node id/);
    });
  });

  describe('HTTP server, media Range, live HyperFrames/Remotion preview & recovery', () => {
    it('enforces session token on POST, saves canvas, streams Range media, and blocks traversal', async () => {
      const cwd = makeTempDir();
      const outputDir = join(cwd, '.video-gen');
      const mediaFile = join(cwd, 'sample.mp4');
      writeFileSync(mediaFile, Buffer.from('0123456789abcdef', 'utf-8'));

      const srv = await startStudioServer({
        cwd,
        outputDir,
        activeJobs: new ActiveJobs(),
        defaultModel: 'seedance-2.6',
        projectTrusted: true,
      });
      servers.push(srv);

      // HTML shell injects boot config & token
      const htmlRes = await fetch(srv.url);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('window.__PI_STUDIO_BOOT__');
      expect(html).toContain(srv.token);

      // Unauthenticated POST is rejected
      const unauthRes = await fetch(`${srv.url}api/canvas/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(createStarterCanvas()),
      });
      expect(unauthRes.status).toBe(403);

      // Authenticated save + reload via /api/state
      const doc = createStarterCanvas();
      doc.title = 'persisted-workflow';
      const saveRes = await fetch(`${srv.url}api/canvas/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Studio-Token': srv.token },
        body: JSON.stringify(doc),
      });
      expect(saveRes.status).toBe(200);

      const stateRes = await fetch(`${srv.url}api/state`);
      const stateJson = (await stateRes.json()) as { canvas: { title: string } };
      expect(stateJson.canvas.title).toBe('persisted-workflow');

      // HTTP Range 206 streaming for local media
      const rangeRes = await fetch(`${srv.url}api/media?path=${encodeURIComponent(mediaFile)}`, {
        headers: { Range: 'bytes=4-9' },
      });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get('content-range')).toBe('bytes 4-9/16');
      expect(await rangeRes.text()).toBe('456789');

      // Path traversal outside workspace is rejected
      const escapeRes = await fetch(`${srv.url}api/media?path=${encodeURIComponent('/etc/hosts')}`);
      expect(escapeRes.status).toBe(404);
    });

    it('gates HyperFrames & Remotion live preview on projectTrusted and injects videoGenAssets', async () => {
      const cwd = makeTempDir();
      const outputDir = join(cwd, '.video-gen');
      const hfDir = join(cwd, 'hf-demo');
      mkdirSync(hfDir, { recursive: true });
      writeFileSync(
        join(hfDir, 'index.html'),
        '<!DOCTYPE html><html><head><title>HF</title></head><body><h1>Hello</h1></body></html>',
      );
      const jobDir = join(outputDir, 'job-hf');
      mkdirSync(jobDir, { recursive: true });
      saveRenderJob(jobDir, {
        jobId: 'job-hf',
        kind: 'render',
        state: 'done',
        specFingerprint: 'fp',
        frameHashes: {},
        shots: {
          s1: {
            state: 'done',
            source: 'local',
            videoPath: join(jobDir, 's1.mp4'),
            videoHash: 'a'.repeat(64),
            localSourceHash: 'b'.repeat(64),
          },
        },
        updatedAt: '2026-12-24T00:00:00.000Z',
      });

      // Untrusted server rejects preview
      const untrusted = await startStudioServer({
        cwd,
        outputDir,
        activeJobs: new ActiveJobs(),
        defaultModel: 'seedance-2.6',
        projectTrusted: false,
      });
      servers.push(untrusted);
      const blocked = await fetch(
        `${untrusted.url}api/preview/hyperframes?projectDir=${encodeURIComponent(hfDir)}&entry=index.html&jobId=job-hf`,
      );
      expect(blocked.status).toBe(403);

      // Trusted server injects window.videoGenAssets + postMessage bridge
      const trusted = await startStudioServer({
        cwd,
        outputDir,
        activeJobs: new ActiveJobs(),
        defaultModel: 'seedance-2.6',
        projectTrusted: true,
      });
      servers.push(trusted);

      const hfRes = await fetch(
        `${trusted.url}api/preview/hyperframes?projectDir=${encodeURIComponent(hfDir)}&entry=index.html&jobId=job-hf`,
      );
      expect(hfRes.status).toBe(200);
      const hfHtml = await hfRes.text();
      expect(hfHtml).toContain('window.videoGenAssets=');
      expect(hfHtml).toContain('pi-studio:seek');
      expect(hfHtml).toContain('/api/media?path=');

      const remRes = await fetch(
        `${trusted.url}api/preview/remotion?projectDir=${encodeURIComponent(cwd)}&compositionId=HeroComp&jobId=job-hf`,
      );
      expect(remRes.status).toBe(200);
      const remHtml = await remRes.text();
      expect(remHtml).toContain('HeroComp');
    });

    it('recovers ambiguous shots (adopt/reset) and runs compiled render-input.json via callback', async () => {
      const cwd = makeTempDir();
      const outputDir = join(cwd, '.video-gen');
      const jobDir = join(outputDir, 'job-rec');
      mkdirSync(jobDir, { recursive: true });
      saveRenderJob(jobDir, {
        jobId: 'job-rec',
        kind: 'render',
        state: 'failed',
        specFingerprint: 'fp',
        frameHashes: {},
        shots: {
          s1: { state: 'ambiguous', attempt: 1 },
          s2: { state: 'ambiguous', attempt: 1 },
        },
        updatedAt: '2026-12-24T00:00:00.000Z',
      });

      let executedSpecPath = '';
      const srv = await startStudioServer({
        cwd,
        outputDir,
        activeJobs: new ActiveJobs(),
        defaultModel: 'seedance-2.6',
        projectTrusted: true,
        onExecuteRender: async ({ renderSpecPath, onUpdate }) => {
          executedSpecPath = renderSpecPath;
          onUpdate('Rendering shot-01');
          return { jobId: 'done-id', finalVideoPath: join(outputDir, 'final.mp4'), shotsDone: 1 };
        },
      });
      servers.push(srv);

      // Adopt s1
      const adoptRes = await fetch(`${srv.url}api/jobs/job-rec/recover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Studio-Token': srv.token },
        body: JSON.stringify({ shotId: 's1', action: 'adopt', taskId: 'cgt-999' }),
      });
      expect(adoptRes.status).toBe(200);

      // Reset s2
      const resetRes = await fetch(`${srv.url}api/jobs/job-rec/recover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Studio-Token': srv.token },
        body: JSON.stringify({ shotId: 's2', action: 'reset' }),
      });
      expect(resetRes.status).toBe(200);

      const updated = loadRenderJob(jobDir)!;
      expect(updated.shots.s1?.state).toBe('submitted');
      expect(updated.shots.s1?.handle?.taskId).toBe('cgt-999');
      expect(updated.shots.s2?.state).toBe('pending');

      // Run workflow compiles to a fresh immutable jobDir/render-input.json
      const runRes = await fetch(`${srv.url}api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Studio-Token': srv.token },
        body: JSON.stringify(createStarterCanvas()),
      });
      expect(runRes.status).toBe(202);
      const runJson = (await runRes.json()) as { jobId: string };
      expect(runJson.jobId).toMatch(/^studio-/);

      // Wait briefly for async callback to settle
      await new Promise((r) => setTimeout(r, 40));
      expect(executedSpecPath).toContain(runJson.jobId);
      const writtenSpec = JSON.parse(readFileSync(executedSpecPath, 'utf-8')) as RenderInput;
      expect(writtenSpec.shots).toHaveLength(1);

      const progRes = await fetch(`${srv.url}api/runs/${encodeURIComponent(runJson.jobId)}`);
      const progJson = (await progRes.json()) as { state: string };
      expect(progJson.state).toBe('done');
    });

    it('auto-discovers HyperFrames/Remotion projects and supports single-shot reruns', async () => {
      const cwd = makeTempDir();
      const outputDir = join(cwd, '.video-gen');
      const hfProj = join(cwd, 'hf-live');
      const remProj = join(cwd, 'rem-live');
      mkdirSync(hfProj, { recursive: true });
      mkdirSync(remProj, { recursive: true });
      writeFileSync(
        join(hfProj, 'index.html'),
        '<html><body><div data-hf="1"></div></body></html>',
      );
      writeFileSync(join(remProj, 'remotion.config.ts'), 'export default {};');

      let singleShotSpecPath = '';
      const srv = await startStudioServer({
        cwd,
        outputDir,
        activeJobs: new ActiveJobs(),
        defaultModel: 'seedance-2.6',
        projectTrusted: true,
        onExecuteRender: async ({ renderSpecPath }) => {
          singleShotSpecPath = renderSpecPath;
          return { jobId: 'shot-ok', finalVideoPath: join(outputDir, 'f.mp4'), shotsDone: 2 };
        },
      });
      servers.push(srv);

      const projRes = await fetch(`${srv.url}api/projects`);
      expect(projRes.status).toBe(200);
      const projJson = (await projRes.json()) as {
        projects: Array<{ kind: string; projectDir: string }>;
      };
      expect(projJson.projects.some((p) => p.kind === 'hyperframes')).toBe(true);
      expect(projJson.projects.some((p) => p.kind === 'remotion')).toBe(true);

      const canvas = createStarterCanvas();
      canvas.nodes.push({
        id: 'vid-unfinished-2',
        type: 'video',
        category: 'VIDEO · SHOT 02',
        meta: 'DRAFT',
        shotId: 'shot-02',
        status: 'pending',
        x: 452,
        y: 340,
        w: 316,
        h: 178,
        inputs: [],
        outputs: [],
      });

      const shotRes = await fetch(`${srv.url}api/jobs/run-shot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Studio-Token': srv.token },
        body: JSON.stringify({ canvas, nodeId: 'vid-shot-01' }),
      });
      expect(shotRes.status).toBe(202);
      await new Promise((r) => setTimeout(r, 40));
      const spec = JSON.parse(readFileSync(singleShotSpecPath, 'utf-8')) as RenderInput;
      // Single-shot run must compile ONLY the selected shot, never sibling unfinished shots
      expect(spec.shots).toHaveLength(1);
      expect(spec.shots[0]!.id).toBe('shot-01');
      expect(spec.shots[0]!.videoPath).toBeUndefined();
    });

    it('auto-discovers and mounts standalone Remotion and HyperFrames video_compose jobs', async () => {
      const cwd = makeTempDir();
      const outputDir = join(cwd, '.video-gen');

      const remJobDir = join(outputDir, 'remotion-demo');
      const hfJobDir = join(outputDir, 'hyperframes-demo');
      mkdirSync(remJobDir, { recursive: true });
      mkdirSync(hfJobDir, { recursive: true });

      writeFileSync(
        join(remJobDir, 'remotion-input.json'),
        JSON.stringify({
          projectDir: join(cwd, 'rem-proj'),
          compositionId: 'ContinuousDemo',
          fps: 30,
        }),
      );
      writeFileSync(
        join(remJobDir, 'remotion-manifest.json'),
        JSON.stringify({
          compositionId: 'ContinuousDemo',
          finalVideoPath: join(remJobDir, 'final_video.mp4'),
          durationSec: 12,
          fps: 30,
        }),
      );
      writeFileSync(join(remJobDir, 'final_video.mp4'), Buffer.from('0000002066747970', 'hex'));

      writeFileSync(
        join(hfJobDir, 'hyperframes-input.json'),
        JSON.stringify({
          projectDir: join(cwd, 'hf-proj'),
          entryPoint: 'index.html',
          fps: 60,
        }),
      );
      writeFileSync(
        join(hfJobDir, 'hyperframes-manifest.json'),
        JSON.stringify({
          finalVideoPath: join(hfJobDir, 'final_video.mp4'),
          durationSec: 8,
          fps: 60,
        }),
      );
      writeFileSync(join(hfJobDir, 'final_video.mp4'), Buffer.from('0000002066747970', 'hex'));

      const srv = await startStudioServer({
        cwd,
        outputDir,
        activeJobs: new ActiveJobs(),
        defaultModel: 'seedance-2.6',
        projectTrusted: true,
      });
      servers.push(srv);

      const stateRes = await fetch(`${srv.url}api/state`);
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as {
        jobs: Array<{ jobId: string; state: string; finalVideoPath?: string; shotsDone: number }>;
      };
      const ids = stateJson.jobs.map((j) => j.jobId);
      expect(ids).toContain('remotion-demo');
      expect(ids).toContain('hyperframes-demo');
      expect(stateJson.jobs.find((j) => j.jobId === 'remotion-demo')?.finalVideoPath).toBe(
        join(remJobDir, 'final_video.mp4'),
      );
      expect(stateJson.jobs.find((j) => j.jobId === 'hyperframes-demo')?.state).toBe('done');

      const remRes = await fetch(`${srv.url}api/jobs/remotion-demo`);
      expect(remRes.status).toBe(200);
      const remJson = (await remRes.json()) as {
        canvas: {
          nodes: Array<{
            id: string;
            type: string;
            compositionId?: string;
            finalVideoPath?: string;
          }>;
        };
      };
      const remCode = remJson.canvas.nodes.find((n) => n.type === 'remotion');
      const remMaster = remJson.canvas.nodes.find((n) => n.id === 'master-cut');
      expect(remCode).toBeDefined();
      expect(remCode?.compositionId).toBe('ContinuousDemo');
      expect(remMaster?.finalVideoPath).toBe(join(remJobDir, 'final_video.mp4'));

      const hfRes = await fetch(`${srv.url}api/jobs/hyperframes-demo`);
      expect(hfRes.status).toBe(200);
      const hfJson = (await hfRes.json()) as {
        canvas: {
          nodes: Array<{
            id: string;
            type: string;
            entryPoint?: string;
            finalVideoPath?: string;
          }>;
        };
      };
      const hfCode = hfJson.canvas.nodes.find((n) => n.type === 'hyperframes');
      const hfMaster = hfJson.canvas.nodes.find((n) => n.id === 'master-cut');
      expect(hfCode).toBeDefined();
      expect(hfCode?.entryPoint).toBe('index.html');
      expect(hfMaster?.finalVideoPath).toBe(join(hfJobDir, 'final_video.mp4'));
    });

    it('honors reuseExisting=false on done shots and rejects malformed pins/durationSec', () => {
      const doc = createStarterCanvas();
      const vid = doc.nodes.find((n) => n.type === 'video')!;
      vid.status = 'done';
      vid.videoPath = '/tmp/old-shot.mp4';
      vid.reuseExisting = false;

      const { spec } = compileCanvasToRenderSpec(doc);
      expect(spec.shots[0]!.videoPath).toBeUndefined();
      expect(spec.shots[0]!.prompt?.visuals).toBeTruthy();

      expect(() =>
        validateCanvasDocument({
          ...doc,
          nodes: [{ ...vid, durationSec: '4" onload="alert(1)' }],
        }),
      ).toThrow(/durationSec/);

      const master = doc.nodes.find((n) => n.type === 'master')!;
      expect(() =>
        validateCanvasDocument({
          ...doc,
          nodes: [
            {
              ...master,
              pins: [{ num: '<img src=x>', x: 10, y: 10, timeSec: 1, author: 'a', note: 'b' }],
            },
          ],
        }),
      ).toThrow(/review pin/);
    });

    it('enforces media extension allowlist, blocks symlink escape, rejects invalid Range, and preserves malformed canvas', async () => {
      const cwd = makeTempDir();
      const outside = makeTempDir();
      const outputDir = join(cwd, '.video-gen');
      mkdirSync(join(outputDir, 'studio'), { recursive: true });

      const htmlFile = join(cwd, 'evil.html');
      const svgFile = join(cwd, 'evil.svg');
      const envFile = join(cwd, '.env');
      const mp4File = join(cwd, 'clip.mp4');
      const outsideMp4 = join(outside, 'secret.mp4');
      const outsideHtml = join(outside, 'index.html');
      writeFileSync(htmlFile, '<script>alert(1)</script>');
      writeFileSync(svgFile, '<svg onload="alert(1)"/>');
      writeFileSync(envFile, 'SECRET=1');
      writeFileSync(mp4File, Buffer.from('0123456789abcdef'));
      writeFileSync(outsideMp4, Buffer.from('outside-secret'));
      writeFileSync(outsideHtml, '<html><body>outside</body></html>');

      const symlinkMp4 = join(cwd, 'escape.mp4');
      symlinkSync(outsideMp4, symlinkMp4);
      const hfProj = join(cwd, 'hf-sym');
      mkdirSync(hfProj, { recursive: true });
      symlinkSync(outsideHtml, join(hfProj, 'index.html'));

      // Malformed workflow.canvas.json must be reported and NOT overwritten
      const corruptPath = join(outputDir, 'studio', 'workflow.canvas.json');
      writeFileSync(corruptPath, '{corrupt json');

      const srv = await startStudioServer({
        cwd,
        outputDir,
        activeJobs: new ActiveJobs(),
        defaultModel: 'seedance-2.6',
        projectTrusted: true,
      });
      servers.push(srv);

      // Non-media extensions rejected with 403
      for (const blocked of [htmlFile, svgFile, envFile]) {
        const res = await fetch(`${srv.url}api/media?path=${encodeURIComponent(blocked)}`);
        expect(res.status).toBe(403);
      }

      // Symlink escaping workspace blocked
      const symMedia = await fetch(`${srv.url}api/media?path=${encodeURIComponent(symlinkMp4)}`);
      expect(symMedia.status).toBe(404);
      const symHf = await fetch(
        `${srv.url}api/preview/hyperframes?projectDir=${encodeURIComponent(hfProj)}&entry=index.html`,
      );
      expect(symHf.status).toBe(404);

      // Malformed Range: bytes=- and out-of-bounds Range return 416
      const badDash = await fetch(`${srv.url}api/media?path=${encodeURIComponent(mp4File)}`, {
        headers: { Range: 'bytes=-' },
      });
      expect(badDash.status).toBe(416);
      const oobRange = await fetch(`${srv.url}api/media?path=${encodeURIComponent(mp4File)}`, {
        headers: { Range: 'bytes=999-1000' },
      });
      expect(oobRange.status).toBe(416);

      // Malformed workflow.canvas.json reported via canvasError and left intact on disk
      const stateRes = await fetch(`${srv.url}api/state`);
      const stateJson = (await stateRes.json()) as { canvasError?: string };
      expect(stateJson.canvasError).toMatch(/malformed/i);
      expect(readFileSync(corruptPath, 'utf-8')).toBe('{corrupt json');
    });

    it('registers /video-gen studio command and shuts down cleanly on session_shutdown', async () => {
      const cwd = makeTempDir();
      const commands = new Map<
        string,
        { description: string; handler: (args: string | undefined, ctx: unknown) => Promise<void> }
      >();
      const hooks = new Map<string, Array<() => Promise<void>>>();
      const notifications: string[] = [];

      const mockPi = {
        registerTool: () => {},
        registerCommand: (
          name: string,
          def: {
            description: string;
            handler: (args: string | undefined, ctx: unknown) => Promise<void>;
          },
        ) => {
          commands.set(name, def);
        },
        on: (event: string, fn: () => Promise<void>) => {
          const list = hooks.get(event) ?? [];
          list.push(fn);
          hooks.set(event, list);
        },
      };

      videoGenExtension(mockPi as never);
      const cmd = commands.get('video-gen');
      expect(cmd).toBeDefined();
      expect(cmd?.description).toContain('studio');

      const mockCtx = {
        cwd,
        ui: { notify: (msg: string) => notifications.push(msg) },
      };

      await cmd!.handler('studio --port 0', mockCtx);
      const startedMsg = notifications.find((m) => m.includes('http://127.0.0.1:'));
      expect(startedMsg).toBeDefined();
      const urlMatch = startedMsg!.match(/http:\/\/127\.0\.0\.1:\d+\//);
      expect(urlMatch).not.toBeNull();

      const liveRes = await fetch(`${urlMatch![0]}api/state`);
      expect(liveRes.status).toBe(200);

      for (const fn of hooks.get('session_shutdown') ?? []) {
        await fn();
      }
      await expect(fetch(`${urlMatch![0]}api/state`)).rejects.toThrow();
    });

    it('sandboxes previews, serves relative HyperFrames assets, injects compose assets, avoids overwriting starter edits, resumes adopted jobs, and preserves shot inputs', async () => {
      const cwd = makeTempDir();
      const outputDir = join(cwd, '.video-gen');
      const hfProj = join(cwd, 'hf-assets');
      mkdirSync(hfProj, { recursive: true });
      writeFileSync(
        join(hfProj, 'index.html'),
        '<html><head><link rel="stylesheet" href="style.css"><script src="./main.js"></script></head><body>ok</body></html>',
      );
      writeFileSync(join(hfProj, 'style.css'), 'body{color:#fff}');
      writeFileSync(join(hfProj, 'main.js'), 'console.log(1);');

      // Standalone compose job with assets
      const composeJobDir = join(outputDir, 'hf-compose-1');
      mkdirSync(composeJobDir, { recursive: true });
      const clipPath = join(cwd, 'hero.mp4');
      writeFileSync(clipPath, Buffer.from('0000002066747970', 'hex'));
      writeFileSync(
        join(composeJobDir, 'hyperframes-input.json'),
        JSON.stringify({
          projectDir: hfProj,
          entryPoint: 'index.html',
          assets: { hero: clipPath },
        }),
      );

      // Existing render job for /resume test
      const resumeJobDir = join(outputDir, 'job-resume-1');
      mkdirSync(resumeJobDir, { recursive: true });
      const resumeSpecPath = join(resumeJobDir, 'render-input.json');
      writeFileSync(
        resumeSpecPath,
        JSON.stringify({
          title: 'Resume Test',
          characters: [{ id: 'hero', description: 'Athletic runner in navy jacket' }],
          shots: [
            {
              id: 's1',
              prompt: { visuals: 'wide', action: 'pan', visibleCharacters: ['hero'] },
              lastFramePath: join(cwd, 'end.png'),
              referenceAssets: [{ modality: 'image', assetId: 'asset-1' }],
            },
          ],
          assembly: {
            type: 'hyperframes',
            projectDir: hfProj,
            entryPoint: 'index.html',
            assets: { logo: join(cwd, 'logo.png') },
          },
        }),
      );

      // Verify import + compile preserves characters, visibleCharacters, lastFramePath, referenceAssets, assembly.assets, timeline assembly, and 64-char duplicate shotId truncation
      const imported = importJobToCanvas({
        jobId: 'job-resume-1',
        renderSpec: JSON.parse(readFileSync(resumeSpecPath, 'utf-8')) as RenderInput,
      });
      const recompiled = compileCanvasToRenderSpec(imported);
      expect(recompiled.spec.characters).toEqual([
        { id: 'hero', description: 'Athletic runner in navy jacket' },
      ]);
      expect(recompiled.spec.shots[0]!.prompt?.visibleCharacters).toEqual(['hero']);
      expect(recompiled.spec.shots[0]!.lastFramePath).toBe(join(cwd, 'end.png'));
      expect(recompiled.spec.shots[0]!.referenceAssets).toEqual([
        { modality: 'image', assetId: 'asset-1' },
      ]);
      expect(
        recompiled.spec.assembly &&
          recompiled.spec.assembly.type === 'hyperframes' &&
          recompiled.spec.assembly.assets,
      ).toEqual({ logo: join(cwd, 'logo.png') });

      // Timeline assembly round-trip preservation
      const timelineImported = importJobToCanvas({
        jobId: 'job-tl-1',
        renderSpec: {
          title: 'Timeline Job',
          shots: [{ id: 's1', videoPath: clipPath }],
          assembly: {
            type: 'timeline',
            timeline: { segments: [{ kind: 'video', src: clipPath }] } as never,
          },
        },
      });
      const timelineRecompiled = compileCanvasToRenderSpec(timelineImported);
      expect(timelineRecompiled.spec.assembly?.type).toBe('timeline');

      // Duplicate 64-char shotId reserves space for suffix
      const longId = 'a'.repeat(64);
      const dupCanvas = createStarterCanvas();
      dupCanvas.nodes.find((n) => n.type === 'video')!.shotId = longId;
      dupCanvas.nodes.push({
        ...dupCanvas.nodes.find((n) => n.type === 'video')!,
        id: 'vid-dup-2',
        shotId: longId,
      });
      const dupCompiled = compileCanvasToRenderSpec(dupCanvas);
      expect(dupCompiled.spec.shots[0]!.id.length).toBeLessThanOrEqual(64);
      expect(dupCompiled.spec.shots[1]!.id.length).toBeLessThanOrEqual(64);
      expect(dupCompiled.spec.shots[1]!.id).not.toBe(dupCompiled.spec.shots[0]!.id);

      expect(() =>
        validateCanvasDocument({
          ...imported,
          nodes: [{ ...imported.nodes[0]!, inputs: {} }],
        }),
      ).toThrow(/inputs must be an array/);

      let resumedSpecPath = '';
      const srv = await startStudioServer({
        cwd,
        outputDir,
        activeJobs: new ActiveJobs(),
        defaultModel: 'seedance-2.6',
        projectTrusted: true,
        onExecuteRender: async ({ renderSpecPath }) => {
          resumedSpecPath = renderSpecPath;
          return {
            jobId: 'job-resume-1',
            finalVideoPath: join(resumeJobDir, 'final_video.mp4'),
            shotsDone: 1,
          };
        },
      });
      servers.push(srv);

      // 1. HyperFrames preview has response-level sandbox CSP, rewrites relative assets, and injects compose assets
      const hfRes = await fetch(
        `${srv.url}api/preview/hyperframes?projectDir=${encodeURIComponent(hfProj)}&entry=index.html&jobId=hf-compose-1`,
      );
      expect(hfRes.status).toBe(200);
      expect(hfRes.headers.get('content-security-policy')).toContain('sandbox allow-scripts;');
      const hfHtml = await hfRes.text();
      expect(hfHtml).toContain('/api/preview/hyperframes-asset?');
      expect(hfHtml).toContain('hero');

      // 2. Sibling preview asset route serves style.css with sandbox CSP (blocks SVG XSS) and supports path-based base URL
      const cssRes = await fetch(
        `${srv.url}api/preview/hyperframes-asset?projectDir=${encodeURIComponent(hfProj)}&file=style.css`,
      );
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get('content-security-policy')).toBe('sandbox');
      expect(await cssRes.text()).toBe('body{color:#fff}');

      const dirToken = Buffer.from(hfProj, 'utf-8').toString('base64url');
      const baseCssRes = await fetch(
        `${srv.url}api/preview/hyperframes-asset/${dirToken}/style.css`,
      );
      expect(baseCssRes.status).toBe(200);
      expect(baseCssRes.headers.get('content-security-policy')).toBe('sandbox');
      expect(await baseCssRes.text()).toBe('body{color:#fff}');

      const badAsset = await fetch(
        `${srv.url}api/preview/hyperframes-asset?projectDir=${encodeURIComponent(hfProj)}&file=../hero.mp4`,
      );
      expect(badAsset.status).toBe(404);

      // 3. Remotion preview with loopback previewUrl allows frame-src for that origin with default-src 'none'
      const remRes = await fetch(
        `${srv.url}api/preview/remotion?compositionId=Main&previewUrl=${encodeURIComponent('http://127.0.0.1:3000')}`,
      );
      expect(remRes.status).toBe(200);
      const remCsp = remRes.headers.get('content-security-policy') ?? '';
      expect(remCsp).toContain("default-src 'none'");
      expect(remCsp).toContain('frame-src http://127.0.0.1:3000');

      // 4. POST /api/projects/init twice does not overwrite edits in the first starter project
      const init1 = await fetch(`${srv.url}api/projects/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Studio-Token': srv.token },
        body: JSON.stringify({ title: 'First' }),
      });
      const init1Json = (await init1.json()) as { project: { projectDir: string } };
      writeFileSync(join(init1Json.project.projectDir, 'index.html'), '<html>CUSTOM_EDIT</html>');

      const init2 = await fetch(`${srv.url}api/projects/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Studio-Token': srv.token },
        body: JSON.stringify({ title: 'Second' }),
      });
      const init2Json = (await init2.json()) as { project: { projectDir: string } };
      expect(init2Json.project.projectDir).not.toBe(init1Json.project.projectDir);
      expect(readFileSync(join(init1Json.project.projectDir, 'index.html'), 'utf-8')).toBe(
        '<html>CUSTOM_EDIT</html>',
      );

      // 5. POST /api/jobs/:jobId/resume runs the existing job's unchanged render-input.json
      const resResume = await fetch(`${srv.url}api/jobs/job-resume-1/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Studio-Token': srv.token },
        body: '{}',
      });
      expect(resResume.status).toBe(202);
      await new Promise((r) => setTimeout(r, 40));
      expect(resumedSpecPath).toBe(resumeSpecPath);

      // 6. Unresolved ambiguous shot in owning job blocks creating a fresh duplicate paid job (409)
      const ambJobDir = join(outputDir, 'job-amb-guard');
      mkdirSync(ambJobDir, { recursive: true });
      const ambManifest: RenderJobManifest = {
        kind: 'render',
        jobId: 'job-amb-guard',
        specFingerprint: 'fp-amb',
        frameHashes: {},
        state: 'failed',
        updatedAt: new Date().toISOString(),
        shots: { 'shot-01': { state: 'ambiguous', attempt: 1, error: 'timeout' } },
      };
      saveRenderJob(ambJobDir, ambManifest);
      const ambCanvas = createStarterCanvas();
      ambCanvas.jobId = 'job-amb-guard';
      const ambRunRes = await fetch(`${srv.url}api/jobs/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Studio-Token': srv.token },
        body: JSON.stringify(ambCanvas),
      });
      expect(ambRunRes.status).toBe(409);
    });
  });
});
