import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Value } from 'typebox/value';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import piVideoGenExtension from '../index.js';
import { makeHyperframesProject } from './hyperframes-fixture.js';

const { safeFetchMock } = vi.hoisted(() => ({ safeFetchMock: vi.fn() }));

vi.mock('@amaster.ai/pi-shared', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  safeFetch: safeFetchMock,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

const suiteDir = join(tmpdir(), 'pi-video-gen-extension');

type ToolDef = {
  name: string;
  outputSchema?: unknown;
  parameters: { properties?: Record<string, unknown>; required?: string[] };
  promptGuidelines?: string[];
  execute: (...args: unknown[]) => Promise<{
    isError?: true;
    content: { type: string; text: string }[];
    details?: Record<string, unknown>;
    structuredContent?: Record<string, unknown>;
  }>;
};

const tools = new Map<string, ToolDef>();
const commands = new Map<
  string,
  { handler: (args: string | undefined, ctx: unknown) => Promise<unknown> }
>();
const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();

const mockPi = {
  on: vi.fn((event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) =>
    handlers.set(event, handler),
  ),
  registerMcpServer: vi.fn(),
  registerTool: vi.fn((t: ToolDef) => tools.set(t.name, t)),
  registerCommand: vi.fn(
    (
      name: string,
      opts: { handler: (args: string | undefined, ctx: unknown) => Promise<unknown> },
    ) => commands.set(name, opts),
  ),
  appendEntry: vi.fn(),
};

function fakeCtx(cwd: string, trusted = false) {
  return {
    cwd,
    isProjectTrusted: () => trusted,
    getAllTools: () => [],
    getActiveTools: () => [] as string[],
    ui: { notify: vi.fn() },
  };
}

function notifiedText(ctx: ReturnType<typeof fakeCtx>): string {
  return ctx.ui.notify.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
}

/** Valid text-only generate params (style+scene are required without a frame). */
const VALID_GENERATE_PARAMS = {
  style: 'cinematic',
  prompt: { scene: 'open sea', visuals: 'static wide shot', action: 'waves rolling' },
};

async function startSession(cwd: string, trusted = false) {
  await handlers.get('session_start')?.(undefined, fakeCtx(cwd, trusted));
}

describe('pi-video-gen extension', () => {
  let cwd: string;
  let home: string;

  beforeEach(async () => {
    tools.clear();
    commands.clear();
    handlers.clear();
    mockPi.appendEntry.mockClear();
    safeFetchMock.mockReset().mockImplementation((input, init) => globalThis.fetch(input, init));
    cwd = join(suiteDir, `proj-${Math.random().toString(36).slice(2, 8)}`);
    home = join(suiteDir, `home-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(cwd, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('PI_AGENT_HOME', join(home, '.pi', 'agent'));
    vi.stubEnv('PI_CODING_AGENT_DIR', join(home, '.pi', 'agent'));
    piVideoGenExtension(mockPi as never);
    await startSession(cwd);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(suiteDir, { recursive: true, force: true });
  });

  it('defaults editable animation guidance to HyperFrames and enforces project trust', async () => {
    const tool = tools.get('video_compose')!;
    expect(tool.promptGuidelines!.join(' ')).toContain('Default to HyperFrames');
    const result = await tool.execute(
      'hf',
      { composeSpecPath: '.video-gen/hf/hyperframes-input.json' },
      undefined,
      undefined,
      fakeCtx(cwd),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('trusted project');
  });

  it.each([
    'plain',
    'comment',
    'attribute',
    'implicit-head',
    'custom-head-tag',
    'iframe-fallback',
    'external-base',
    'cli-browser',
    'nested-base-comment',
    'nested-base-script',
    'nested-base-attribute',
    'nested-author-base',
    'nested-svg-template',
    'nested-relative-base',
    'nested-custom-base-tag',
  ] as const)('renders and resumes a HyperFrames project through video_compose (%s)', async (markup) => {
    const { createRequire } = await import('node:module');
    const { runFfmpegCommand } = await import('../ffmpeg.js');
    const project = join(cwd, 'html-project');
    const source = join(cwd, 'source.mp4');
    const ffmpegPath = createRequire(import.meta.url)('ffmpeg-static') as string;
    await runFfmpegCommand(ffmpegPath, [
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=160x90:r=10',
      '-t',
      '2',
      '-c:v',
      'mpeg4',
      '-y',
      source,
    ]);
    makeHyperframesProject(project, source);
    let entry = readFileSync(join(project, 'index.html'), 'utf8');
    if (markup === 'comment')
      entry = entry.replace('<html>', '<!-- Put scripts in <head> --><html>');
    if (markup === 'attribute') entry = entry.replace('<html>', '<html data-note="<head>">');
    if (markup === 'implicit-head') entry = entry.replace('<head></head>', '');
    if (markup === 'custom-head-tag')
      entry = entry
        .replace(
          '<head></head>',
          '<script>window.assetAtAuthorTime=Boolean(window.videoGenAssets);</script>',
        )
        .replace('<body>', '<body><head-widget></head-widget>');
    if (markup === 'iframe-fallback')
      entry = entry
        .replace('<head></head>', '')
        .replace(
          '<body>',
          '<body><iframe><head>Fallback</head></iframe><script>window.assetAtAuthorTime=Boolean(window.videoGenAssets);</script>',
        );
    if (markup === 'external-base')
      entry = entry.replace('<head>', '<head><base href="https://cdn.example/media/">');
    if (markup === 'cli-browser') {
      vi.stubEnv('HYPERFRAMES_BROWSER_PATH', undefined);
      writeFileSync(join(project, 'cached-browser-required'), 'yes');
    }
    const nested = markup.startsWith('nested-');
    if (nested) {
      const resourceDir = ['nested-author-base', 'nested-svg-template'].includes(markup)
        ? 'media'
        : markup === 'nested-relative-base'
          ? 'scenes/media'
          : 'scenes';
      mkdirSync(join(project, resourceDir), { recursive: true });
      mkdirSync(join(project, 'scenes'), { recursive: true });
      writeFileSync(join(project, resourceDir, 'poster.png'), 'image');
      entry = entry.replace('<body>', '<body><img data-review-relative src="poster.png">');
      if (markup === 'nested-base-comment')
        entry = entry.replace('<head>', '<!-- no <base> needed --><head>');
      if (markup === 'nested-custom-base-tag')
        entry = entry.replace('<body>', '<body><base-card href="/wrong/"></base-card>');
      if (markup === 'nested-base-script')
        entry = entry.replace('</head>', '<script>const note="<base>";</script></head>');
      if (markup === 'nested-base-attribute')
        entry = entry.replace('<html>', '<html data-note="<base>">');
      if (markup === 'nested-svg-template')
        entry = entry.replace('<head>', '<head><template><svg/></template><base href="/media/">');
      if (markup === 'nested-author-base')
        entry = entry.replace('<head>', '<head><base href="/media/">');
      if (markup === 'nested-relative-base')
        entry = entry.replace('<head>', '<head><base href="media/">');
      writeFileSync(join(project, 'scenes', 'intro.html'), entry);
    }
    writeFileSync(join(project, 'index.html'), entry);
    const original = readFileSync(join(project, 'index.html'), 'utf8');
    const job = join(cwd, '.video-gen', 'html-compose');
    mkdirSync(job, { recursive: true });
    const composeSpecPath = join(job, 'hyperframes-input.json');
    writeFileSync(
      composeSpecPath,
      JSON.stringify({
        projectDir: project,
        durationSec: 2,
        browserExecutable: markup === 'cli-browser' ? undefined : process.execPath,
        assets: { demo: source },
        ...(nested ? { entryPoint: 'scenes/intro.html' } : {}),
        qcTimesSec: [0.9],
      }),
    );
    const tool = tools.get('video_compose')!;
    const first = await tool.execute(
      'hf',
      { composeSpecPath },
      undefined,
      undefined,
      fakeCtx(cwd, true),
    );
    expect(first.isError).toBeUndefined();
    expect(first.structuredContent?.qcStatus).toBe('recorded');
    expect(first.structuredContent?.qcFrames).toHaveLength(4);
    expect(first.content[0]!.text).toContain('HyperFrames video ready');
    expect(readFileSync(join(project, 'index.html'), 'utf8')).toBe(original);
    const resumed = await tool.execute(
      'hf',
      { composeSpecPath },
      undefined,
      undefined,
      fakeCtx(cwd, true),
    );
    expect(resumed.structuredContent?.resumed).toBe(true);
    writeFileSync(first.structuredContent!.finalVideoPath as string, 'tampered');
    const changed = await tool.execute(
      'hf',
      { composeSpecPath },
      undefined,
      undefined,
      fakeCtx(cwd, true),
    );
    expect(changed.isError).toBe(true);
    expect(changed.content[0]!.text).toContain('changed');
  });

  it('cancels HyperFrames browser discovery before starting the renderer', async () => {
    vi.stubEnv('HYPERFRAMES_BROWSER_PATH', undefined);
    const project = join(cwd, 'browser-project');
    const job = join(cwd, '.video-gen', 'browser-cancel');
    makeHyperframesProject(project, join(cwd, 'unused.mp4'));
    mkdirSync(job, { recursive: true });
    writeFileSync(join(project, 'browser-discovery-wait'), 'yes');
    const composeSpecPath = join(job, 'hyperframes-input.json');
    writeFileSync(composeSpecPath, JSON.stringify({ projectDir: project, durationSec: 2 }));
    const controller = new AbortController();
    const running = tools
      .get('video_compose')!
      .execute(
        'browser-cancel',
        { composeSpecPath },
        controller.signal,
        undefined,
        fakeCtx(cwd, true),
      );
    try {
      await vi.waitFor(() =>
        expect(
          Number(readFileSync(join(project, 'browser-discovery.pid'), 'utf8')),
        ).toBeGreaterThan(0),
      );
      const pid = Number(readFileSync(join(project, 'browser-discovery.pid'), 'utf8'));
      controller.abort();
      const result = await running;
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain('cancelled');
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    } finally {
      controller.abort();
      await running;
    }
  });

  it.each([
    'fail',
    'wait',
  ] as const)('sanitizes HyperFrames failure and stops cancelled CLI processes (%s)', async (mode) => {
    const project = join(cwd, 'html-project');
    const job = join(cwd, '.video-gen', 'html-failure');
    mkdirSync(job, { recursive: true });
    makeHyperframesProject(project, join(cwd, 'unused.mp4'));
    const marker = join(cwd, 'cli.pid');
    writeFileSync(join(project, mode), mode === 'wait' ? marker : '');
    const composeSpecPath = join(job, 'hyperframes-input.json');
    writeFileSync(
      composeSpecPath,
      JSON.stringify({ projectDir: project, durationSec: 2, browserExecutable: process.execPath }),
    );
    const controller = new AbortController();
    const running = tools
      .get('video_compose')!
      .execute('hf', { composeSpecPath }, controller.signal, undefined, fakeCtx(cwd, true));
    let pid: number | undefined;
    try {
      if (mode === 'wait') {
        await vi.waitFor(() => {
          pid = Number(readFileSync(marker, 'utf8'));
          expect(pid).toBeGreaterThan(0);
        });
        controller.abort();
      }
      const result = await running;
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toMatch(mode === 'wait' ? /cancelled/ : /rendering failed/);
      expect(JSON.stringify(result)).not.toContain('secret-provider-body');
      expect(mockPi.appendEntry).not.toHaveBeenCalled();
      if (pid) expect(() => process.kill(pid!, 0)).toThrow();
    } finally {
      controller.abort();
      await running;
    }
  });

  it('preserves an existing final video when a fresh HyperFrames job conflicts', async () => {
    const project = join(cwd, 'html-project');
    const job = join(cwd, '.video-gen', 'html-conflict');
    mkdirSync(job, { recursive: true });
    makeHyperframesProject(project, join(cwd, 'unused.mp4'));
    writeFileSync(join(job, 'final_video.mp4'), 'user-data');
    const composeSpecPath = join(job, 'hyperframes-input.json');
    writeFileSync(
      composeSpecPath,
      JSON.stringify({ projectDir: project, durationSec: 2, browserExecutable: process.execPath }),
    );
    const result = await tools
      .get('video_compose')!
      .execute('hf', { composeSpecPath }, undefined, undefined, fakeCtx(cwd, true));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('already exists');
    expect(readFileSync(join(job, 'final_video.mp4'), 'utf8')).toBe('user-data');
  });

  it('declares typed capabilities and safe errors for every public video tool', async () => {
    for (const tool of tools.values()) expect(tool.outputSchema).toBeDefined();
    const capabilities = await tools.get('video_capabilities')!.execute();
    expect(
      Value.Check(
        tools.get('video_capabilities')!.outputSchema as never,
        capabilities.structuredContent,
      ),
    ).toBe(true);
    expect(capabilities.structuredContent).toHaveProperty('activeId', 'doubao-seedance-2-0-260128');
    expect(capabilities.structuredContent).toHaveProperty('capabilities.nativeAudio', true);
    const failed = await tools
      .get('video_compose')!
      .execute('bad', { composeSpecPath: 'absent.json' }, undefined, undefined, fakeCtx(cwd));
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toHaveProperty('error');
  });

  it('registers tools, command, and lifecycle handlers', () => {
    expect(tools.has('video_generate')).toBe(true);
    expect(tools.has('video_render')).toBe(true);
    expect(tools.has('video_compose')).toBe(true);
    expect(tools.has('video_capabilities')).toBe(true);
    expect(commands.has('video-gen')).toBe(true);
    expect(handlers.has('session_start')).toBe(true);
  });

  it('routes local composition separately from AI preflight and discloses network narration', () => {
    const compose = tools.get('video_compose')!.promptGuidelines!.join('\n');
    expect(compose).toContain('Local composition skips video_capabilities');
    expect(compose).toContain('optional narration sends text to Microsoft Edge TTS');
    expect(compose).not.toContain('all local');
    expect(compose).toContain('qcTimesSec');
    expect(tools.get('video_generate')!.promptGuidelines!.join('\n')).toContain(
      'read the video-gen skill',
    );
  });

  it('returns a typed error for invalid Remotion review times through video_compose', async () => {
    const job = join(cwd, '.video-gen', 'invalid-review');
    mkdirSync(job, { recursive: true });
    const specPath = join(job, 'remotion-input.json');
    writeFileSync(
      specPath,
      JSON.stringify({ projectDir: cwd, compositionId: 'Promo', qcTimesSec: [-1] }),
    );
    const tool = tools.get('video_compose')!;
    const result = await tool.execute(
      'review',
      { composeSpecPath: specPath },
      undefined,
      undefined,
      fakeCtx(cwd, true),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toHaveProperty(
      'error.message',
      expect.stringContaining('qcTimesSec'),
    );
    expect(Value.Check(tool.outputSchema as never, result.structuredContent)).toBe(true);
  });

  it('exposes lastFrame in the schema for Seedance 2.0 (supportsFirstLastFrame)', () => {
    const params = tools.get('video_generate')!.parameters;
    const props = params.properties ?? {};
    expect(Object.keys(props)).toContain('lastFrame');
    expect(Object.keys(props)).toContain('prompt');
    expect(Object.keys(props)).toContain('jobId');
    expect(Object.keys(props)).toContain('style');
    expect(Object.keys(props)).toContain('characters');
    // prompt is optional at the schema level so a resume call may pass only jobId;
    // fresh-submit validation enforces it inside execute().
    expect(params.required ?? []).not.toContain('prompt');
    const promptProps =
      (props.prompt as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
    expect(Object.keys(promptProps)).toEqual(
      expect.arrayContaining([
        'scene',
        'visuals',
        'action',
        'effects',
        'audio',
        'visibleCharacters',
      ]),
    );
    expect(Object.keys(props)).toContain('referenceAssets');
  });

  it('keeps compose identity entirely in the immutable spec path', () => {
    const params = tools.get('video_compose')!.parameters.properties ?? {};
    expect(Object.keys(params)).toEqual(['composeSpecPath']);
  });

  it('guides timeline compose to reuse suitable media and honor requested replacements', () => {
    const guidance = tools.get('video_compose')!.promptGuidelines?.join('\n') ?? '';
    expect(guidance).toMatch(/reuse suitable existing images\/screenshots\/clips first/i);
    expect(guidance).toMatch(
      /image_generate for missing visuals or explicitly requested replacements/i,
    );
    expect(guidance).toMatch(/exactly one image or video/i);
    expect(guidance).toMatch(/subtitles\.mode "burn"/i);
    expect(guidance).not.toMatch(/generate images first/i);
  });

  it('video_capabilities lists the registry and active model', async () => {
    const result = await tools.get('video_capabilities')!.execute();
    const text = result.content[0]!.text;
    expect(text).toContain('doubao-seedance-2-0-260128');
    expect(text).toContain('Native audio: yes');
    expect(text).toContain('Trusted asset references: image, video, audio');
    expect(result.isError).toBeUndefined();
  });

  it('bounds video_capabilities output for a large custom registry', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        'pi-video-gen': {
          customProviders: {
            bulk: {
              api: 'ark',
              apiKey: 'k',
              models: Array.from({ length: 6_000 }, (_, i) => `custom-model-${i}`),
            },
          },
        },
      }),
    );
    await startSession(cwd);
    const result = await tools.get('video_capabilities')!.execute();
    expect(Buffer.byteLength(result.content[0]!.text, 'utf-8')).toBeLessThan(50 * 1024);
  });

  it('video_generate fails with key guidance when no api key is configured', async () => {
    const result = await tools
      .get('video_generate')!
      .execute('call-1', VALID_GENERATE_PARAMS, undefined, undefined, fakeCtx(cwd));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/api key/i);
  });

  it('video_generate parks an ambiguous submit and resumes a confirmed task without resubmitting', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);

    let submits = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (init?.method === 'POST') {
          submits++;
          return new Response(JSON.stringify({}), { status: 200 });
        }
        if (String(_url).endsWith('/tasks/typo')) return new Response('', { status: 404 });
        if (String(_url).endsWith('/tasks/paid-1')) {
          return Response.json({
            status: 'succeeded',
            content: { video_url: 'https://93.184.216.34/video.mp4' },
          });
        }
        if (String(_url).endsWith('/video.mp4'))
          return new Response(Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]));
        throw new Error('unexpected request');
      }),
    );
    try {
      const first = await tools
        .get('video_generate')!
        .execute('c1', VALID_GENERATE_PARAMS, undefined, undefined, fakeCtx(cwd));
      expect(first.isError).toBe(true);
      const jobId = String(first.details?.jobId);
      expect(jobId).toMatch(/^gen-/);
      const manifest = JSON.parse(
        readFileSync(join(cwd, '.video-gen', 'single', jobId, 'manifest.json'), 'utf-8'),
      );
      expect(manifest.state).toBe('ambiguous');
      expect(first.structuredContent).toHaveProperty('state', 'ambiguous');
      expect(first.structuredContent).toHaveProperty('jobId', jobId);
      const input = JSON.parse(
        readFileSync(join(cwd, '.video-gen', 'single', jobId, 'input.json'), 'utf-8'),
      );
      expect(input.requestId).toBe(jobId);

      const resumed = await tools
        .get('video_generate')!
        .execute('c2', { ...VALID_GENERATE_PARAMS, jobId }, undefined, undefined, fakeCtx(cwd));
      expect(resumed.isError).toBe(true);
      expect(resumed.content[0]!.text).toMatch(/ambiguous|MAY exist/i);
      expect(resumed.structuredContent).toHaveProperty('state', 'ambiguous');
      expect(
        Value.Check(tools.get('video_generate')!.outputSchema as never, resumed.structuredContent),
      ).toBe(true);
      const ctx = fakeCtx(cwd);
      const recover = commands.get('video-gen')!.handler;
      const path = join(cwd, '.video-gen', 'single', jobId, 'manifest.json');
      await recover(`recover ${jobId} adopt <taskId>`, ctx);
      expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual(manifest);
      const inputPath = join(cwd, '.video-gen', 'single', jobId, 'input.json');
      writeFileSync(inputPath, JSON.stringify({ ...input, prompt: 'changed' }));
      await recover(`recover ${jobId} adopt other`, ctx);
      expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual(manifest);
      writeFileSync(inputPath, JSON.stringify(input));

      await recover(`recover ${jobId} adopt typo`, ctx);
      const missing = await tools
        .get('video_generate')!
        .execute('missing', { jobId }, undefined, undefined, ctx);
      expect(missing.content[0]!.text).toContain(`recover ${jobId} adopt`);
      expect(JSON.parse(readFileSync(path, 'utf-8')).handle.taskId).toBe('typo');
      await recover(`recover ${jobId} adopt paid-1`, ctx);
      expect(notifiedText(ctx)).toContain('paid-1');
      const adopted = JSON.parse(readFileSync(path, 'utf-8'));
      expect(adopted).toMatchObject({
        state: 'submitted',
        handle: { taskId: 'paid-1', requestFingerprint: manifest.requestFingerprint },
      });
      expect(adopted.error).toBeUndefined();
      await recover(`recover ${jobId} adopt replacement`, ctx);
      expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual(adopted);
      expect(first.content[0]!.text).toContain(`recover ${jobId} adopt`);

      const collected = await tools
        .get('video_generate')!
        .execute('c3', { jobId }, undefined, undefined, ctx);
      expect(collected.isError).toBeFalsy();
      expect(collected.details?.taskId).toBe('paid-1');
      expect(JSON.parse(readFileSync(path, 'utf-8')).state).toBe('done');
      expect(submits).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('submits custom Veo duration overrides through the resolved provider', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        'pi-video-gen': {
          defaultModel: 'relay-veo',
          customProviders: {
            relay: {
              api: 'openrouter',
              apiKey: 'k',
              models: [
                {
                  id: 'google/veo-3.1',
                  alias: 'relay-veo',
                  capabilities: { durationValues: [5] },
                  defaultDurationSec: 5,
                },
              ],
            },
          },
        },
      }),
    );
    await startSession(cwd);
    let submitted: Record<string, unknown> | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        if (init?.method === 'POST') {
          submitted = JSON.parse(String(init.body));
          return new Response(JSON.stringify({ id: 'relay-task' }), { status: 202 });
        }
        return new Response(JSON.stringify({ status: 'failed', error: 'fixture finished' }));
      }),
    );
    try {
      const tool = tools.get('video_generate')!;
      expect(tool.parameters.properties?.durationSec).toHaveProperty('enum', [5]);
      await tool.execute(
        'custom-duration',
        { ...VALID_GENERATE_PARAMS, durationSec: 5 },
        undefined,
        undefined,
        fakeCtx(cwd),
      );
      expect(submitted?.model).toBe('google/veo-3.1');
      expect(submitted?.duration).toBe(5);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('advertises and validates the exact Veo duration choices before network calls', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        'pi-video-gen': { defaultModel: 'veo-3.1', providers: { openrouter: { apiKey: 'k' } } },
      }),
    );
    await startSession(cwd);
    const tool = tools.get('video_generate')!;
    expect(tool.parameters.properties?.durationSec).toHaveProperty('enum', [4, 6, 8]);
    const result = await tool.execute(
      'bad-duration',
      { ...VALID_GENERATE_PARAMS, durationSec: 5 },
      undefined,
      undefined,
      fakeCtx(cwd),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/4, 6, 8/);
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it('video_generate rejects out-of-range duration before any network call', async () => {
    // give it a key so validation reaches the duration check
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);

    const result = await tools
      .get('video_generate')!
      .execute(
        'call-1',
        { ...VALID_GENERATE_PARAMS, durationSec: 99 },
        undefined,
        undefined,
        fakeCtx(cwd),
      );
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/durationSec must be 4-15s/);
  });

  it('video_generate rejects too many Seedance video assets before any network call', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);

    const result = await tools.get('video_generate')!.execute(
      'call-1',
      {
        ...VALID_GENERATE_PARAMS,
        referenceAssets: Array.from({ length: 4 }, (_, index) => ({
          modality: 'video',
          assetId: `asset-video-${index}`,
        })),
      },
      undefined,
      undefined,
      fakeCtx(cwd),
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/video references \(4\).*at most 3/i);
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it('/video-gen doctor reports key/ffmpeg/image_generate/trust status', async () => {
    const ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('doctor', ctx);
    const text = notifiedText(ctx);
    expect(text).toContain('model: doubao-seedance-2-0-260128');
    expect(text).toMatch(/api key missing/i);
    expect(text).toMatch(/ffmpeg/);
    expect(text).toMatch(/libx264/);
    expect(text).toMatch(/image_generate/);
    expect(text).toMatch(/CJK font/);
    expect(text).toMatch(/not trusted/);
  });

  it('/video-gen generate rejects freeform text and points at flag usage', async () => {
    const ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('generate a cat in the rain', ctx);
    expect(notifiedText(ctx)).toMatch(/Unrecognized text/);
    expect(notifiedText(ctx)).toMatch(/--visuals/);
  });

  it('/video-gen generate rejects unknown flags and non-integer durations', async () => {
    const ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('generate --visuals "v" --action "a" --bogus x', ctx);
    expect(notifiedText(ctx)).toMatch(/Unknown flag\(s\): --bogus/);

    const ctx2 = fakeCtx(cwd);
    await commands
      .get('video-gen')!
      .handler('generate --visuals "v" --action "a" --duration 4.5', ctx2);
    expect(notifiedText(ctx2)).toMatch(/--duration must be an integer/);
  });

  it('/video-gen generate rejects an unterminated quoted value before any submit', async () => {
    const ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('generate --visuals "wide --action waves', ctx);
    expect(notifiedText(ctx)).toMatch(/Unterminated quoted value/);
  });

  it('video_generate rejects an empty-string aspectRatio instead of fingerprinting it', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);
    const result = await tools
      .get('video_generate')!
      .execute(
        'c1',
        { ...VALID_GENERATE_PARAMS, aspectRatio: '' },
        undefined,
        undefined,
        fakeCtx(cwd),
      );
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/aspectRatio must be a non-empty string/);
  });

  it('/video-gen generate surfaces structured-prompt validation errors', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);

    const ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('generate --action "waves rolling"', ctx);
    expect(notifiedText(ctx)).toMatch(/visuals is required/);

    const ctx2 = fakeCtx(cwd);
    await commands
      .get('video-gen')!
      .handler('generate --visuals "static wide shot" --action "waves rolling"', ctx2);
    expect(notifiedText(ctx2)).toMatch(/style.*required for text-to-video/);
  });

  it('/video-gen generate assembles the flags into the submitted prompt', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);

    let submitted: Record<string, unknown> | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === 'POST') {
          submitted = JSON.parse(String(init.body));
          return new Response(JSON.stringify({ id: 'task-1' }), { status: 200 });
        }
        if (u.includes('/contents/generations/tasks/')) {
          return new Response(
            JSON.stringify({
              status: 'succeeded',
              content: { video_url: 'https://93.184.216.34/v.mp4' },
            }),
            { status: 200 },
          );
        }
        const header = Buffer.alloc(16);
        header.write('ftyp', 4, 'ascii');
        return new Response(new Uint8Array(header), { status: 200 });
      }),
    );
    try {
      const ctx = fakeCtx(cwd);
      // escaped quotes inside --audio: dialogue lines carry them by convention
      await commands
        .get('video-gen')!
        .handler(
          'generate --style "cinematic" --scene "open sea" --visuals "static wide shot" --action "waves rolling" --audio "[Speaker] Alice (soft): \\"We\'re here.\\"" --negative "no text" --duration 5',
          ctx,
        );
      expect(notifiedText(ctx)).toMatch(/Video clip ready/);
      const content = (submitted!.content as { type: string; text: string }[])[0]!;
      expect(content.text).toBe(
        '[Style] cinematic\n[Scene] open sea\n[Visuals] static wide shot\n[Action] waves rolling\n[Audio] [Speaker] Alice (soft): "We\'re here."\nNegative: no text',
      );
      expect(submitted!.duration).toBe(5);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('/video-gen generate sends current-account trusted assets in modality order', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);

    let submitted: Record<string, unknown> | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        if (init?.method === 'POST') {
          submitted = JSON.parse(String(init.body));
          return Response.json({ id: 'task-assets' });
        }
        if (String(url).includes('/contents/generations/tasks/')) {
          return Response.json({
            status: 'succeeded',
            content: { video_url: 'https://93.184.216.34/v.mp4' },
          });
        }
        const header = Buffer.alloc(16);
        header.write('ftyp', 4, 'ascii');
        return new Response(new Uint8Array(header));
      }),
    );
    try {
      const ctx = fakeCtx(cwd);
      await commands
        .get('video-gen')!
        .handler(
          'generate --style cinematic --scene studio --visuals portrait --action speaks --asset-images asset://asset-avatar-1,asset-avatar-2 --asset-videos asset-motion-1 --asset-audios asset-voice-1',
          ctx,
        );
      expect(notifiedText(ctx)).toMatch(/Video clip ready/);
      expect((submitted!.content as Record<string, unknown>[]).slice(1)).toEqual([
        {
          type: 'image_url',
          image_url: { url: 'asset://asset-avatar-1' },
          role: 'reference_image',
        },
        {
          type: 'image_url',
          image_url: { url: 'asset://asset-avatar-2' },
          role: 'reference_image',
        },
        {
          type: 'video_url',
          video_url: { url: 'asset://asset-motion-1' },
          role: 'reference_video',
        },
        {
          type: 'audio_url',
          audio_url: { url: 'asset://asset-voice-1' },
          role: 'reference_audio',
        },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('/video-gen doctor reports the active custom provider and its key', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        'pi-video-gen': {
          defaultModel: 'custom-kling',
          customProviders: {
            proxy: { api: 'kling', apiKey: 'k', models: ['custom-kling'] },
          },
        },
      }),
    );
    await startSession(cwd);

    const ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('doctor', ctx);
    const text = notifiedText(ctx);
    expect(text).toContain('model: custom-kling [kling]');
    expect(text).toContain('Kling API key configured');
    expect(text).not.toContain('ark api key');
  });

  it('video_generate points a missing custom key at the custom provider entry', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        'pi-video-gen': {
          defaultModel: 'custom-kling',
          customProviders: {
            proxy: { api: 'kling', models: ['custom-kling'] },
          },
        },
      }),
    );
    await startSession(cwd);

    const result = await tools
      .get('video_generate')!
      .execute('call-1', VALID_GENERATE_PARAMS, undefined, undefined, fakeCtx(cwd));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('pi-video-gen.customProviders.proxy.apiKey');
    expect(result.content[0]!.text).not.toContain('pi-video-gen.providers.kling.apiKey');
  });

  it('rejects changed first frames before saving assets or submitting a paid clip', async () => {
    const agent = join(home, '.pi', 'agent');
    mkdirSync(agent, { recursive: true });
    writeFileSync(
      join(agent, 'settings.json'),
      JSON.stringify({
        'pi-video-gen': { providers: { ark: { apiKey: 'fixture' } } },
      }),
    );
    await startSession(cwd);
    writeFileSync(join(cwd, 'frame.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    try {
      const result = await tools
        .get('video_generate')!
        .execute(
          'stale',
          { ...VALID_GENERATE_PARAMS, firstFrame: 'frame.png', firstFrameSha256: '0'.repeat(64) },
          undefined,
          undefined,
          fakeCtx(cwd),
        );
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/first frame changed/);
      const ctx = fakeCtx(cwd);
      await commands
        .get('video-gen')!
        .handler(
          `generate --visuals sea --action waves --first-frame frame.png --first-frame-sha256 ${'0'.repeat(64)}`,
          ctx,
        );
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringMatching(/first frame changed/),
        'error',
      );
      expect(readdirSync(join(cwd, '.video-gen'), { recursive: true })).not.toContainEqual(
        expect.stringContaining('assets'),
      );
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('advertises and enforces Kling frame formats for both frames', async () => {
    expect(tools.get('video_generate')!.parameters.properties!.firstFrame).toMatchObject({
      description: expect.stringContaining('png/jpg/webp'),
    });
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        'pi-video-gen': { defaultModel: 'kling-3.0', providers: { kling: { apiKey: 'k' } } },
      }),
    );
    await startSession(cwd);
    const tool = tools.get('video_generate')!;
    for (const field of ['firstFrame', 'lastFrame']) {
      const schema = tool.parameters.properties![field];
      expect(schema).toMatchObject({ description: expect.stringContaining('png/jpg') });
      expect(JSON.stringify(schema)).not.toMatch(/webp/i);
    }
    writeFileSync(join(cwd, 'frame.png'), Buffer.from('RIFF0000WEBP'));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const result = await tool.execute(
        'c1',
        { ...VALID_GENERATE_PARAMS, firstFrame: 'frame.png' },
        undefined,
        undefined,
        fakeCtx(cwd),
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: 'video_generate_failed',
          message: expect.stringContaining('No video request was sent'),
        },
      });
      expect(result.content[0]!.text).toMatch(/^\[video_generate_failed\].*png\/jpg/i);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hides and rejects trusted assets when the active wire adapter does not support them', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        'pi-video-gen': {
          defaultModel: 'seedance-relay',
          customProviders: {
            relay: {
              api: 'newapi',
              baseUrl: 'https://relay.example',
              apiKey: 'k',
              models: [
                {
                  id: 'doubao-seedance-2-0-260128',
                  alias: 'seedance-relay',
                },
              ],
            },
          },
        },
      }),
    );
    await startSession(cwd);

    expect(tools.get('video_generate')!.parameters.properties).not.toHaveProperty(
      'referenceAssets',
    );
    const result = await tools.get('video_generate')!.execute(
      'c1',
      {
        ...VALID_GENERATE_PARAMS,
        referenceAssets: [{ modality: 'image', assetId: 'asset-avatar-1' }],
      },
      undefined,
      undefined,
      fakeCtx(cwd),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/newapi.*does not support trusted asset/i);
  });

  it.each([
    'ark',
    'sand',
  ])('video_generate applies %s model defaults and input roles', async (provider) => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        'pi-video-gen': {
          defaultModel: provider === 'sand' ? 'magi-2' : 'seedance-2.0',
          providers: { [provider]: { apiKey: 'k' } },
        },
      }),
    );
    await startSession(cwd);

    const framePath = join(cwd, 'frame.png');
    writeFileSync(framePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const seen: { url: string; body?: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('/contents/generations/tasks') && init?.method === 'POST') {
          seen.push({ url: u, body: JSON.parse(String(init.body)) });
          return new Response(JSON.stringify({ id: 'task-1' }), { status: 200 });
        }
        if (u.includes('/contents/generations/tasks/')) {
          return new Response(
            JSON.stringify({
              status: 'succeeded',
              content: { video_url: 'https://93.184.216.34/v.mp4' },
            }),
            { status: 200 },
          );
        }
        const header = Buffer.alloc(16);
        header.write('ftyp', 4, 'ascii');
        return new Response(new Uint8Array(header), { status: 200 });
      }),
    );
    try {
      if (provider === 'sand') {
        const invalid = await tools
          .get('video_generate')!
          .execute(
            'tail-only',
            { ...VALID_GENERATE_PARAMS, lastFrame: framePath },
            undefined,
            undefined,
            fakeCtx(cwd),
          );
        expect(invalid.isError).toBe(true);
        expect(invalid.content[0]?.text).toMatch(/lastFrame requires firstFrame/);
        expect(seen).toHaveLength(0);
      }
      const result = await tools.get('video_generate')!.execute(
        'c1',
        {
          ...VALID_GENERATE_PARAMS,
          ...(provider === 'sand'
            ? { referenceAssets: [{ modality: 'video', assetId: 'asset://123' }] }
            : { firstFrame: framePath }),
        },
        undefined,
        undefined,
        fakeCtx(cwd),
      );
      expect(result.isError, result.content[0]?.text).toBeUndefined();
      const submit = seen[0]!.body!;
      const content = submit.content as { type: string; role?: string }[];
      if (provider === 'sand') {
        expect(seen[0]?.url).toBe(
          'https://api.sand.ai/compatible/ark/api/v3/contents/generations/tasks',
        );
        expect(content[1]).toEqual({
          type: 'video_url',
          role: 'reference_video',
          video_url: { url: 'asset://123' },
        });
        expect(submit).not.toHaveProperty('watermark');
      } else {
        expect(content[1]?.role).toBe('first_frame');
      }
      expect(submit.resolution).toBe('1080p'); // model default applied
      expect(submit.ratio).toBe('16:9');
      expect(submit.duration).toBe(5);
      expect(submit.generate_audio).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('video_generate resolves relative frame paths against the session cwd', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);
    // frame lives at <ctx.cwd>/frame.png; passed as a RELATIVE path
    writeFileSync(
      join(cwd, 'frame.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    let submitted: Record<string, unknown> | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === 'POST') {
          submitted = JSON.parse(String(init.body));
          return new Response(JSON.stringify({ id: 'task-1' }), { status: 200 });
        }
        if (u.includes('/contents/generations/tasks/')) {
          return new Response(
            JSON.stringify({
              status: 'succeeded',
              content: { video_url: 'https://93.184.216.34/v.mp4' },
            }),
            { status: 200 },
          );
        }
        const header = Buffer.alloc(16);
        header.write('ftyp', 4, 'ascii');
        return new Response(new Uint8Array(header), { status: 200 });
      }),
    );
    try {
      const result = await tools.get('video_generate')!.execute(
        'c1',
        {
          prompt: { visuals: 'static wide shot', action: 'waves rolling' },
          firstFrame: 'frame.png',
        },
        undefined,
        undefined,
        fakeCtx(cwd),
      );
      expect(result.isError).toBeUndefined(); // would fail with unreadable image if not resolved
      expect((submitted!.content as { role?: string }[])[1]?.role).toBe('first_frame');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('resume refuses when the frozen task identity no longer matches settings', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);

    // a job created under a DIFFERENT model/endpoint
    const jobId = 'gen-old-job';
    const jobDir = join(cwd, '.video-gen', 'single', jobId);
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(
      join(jobDir, 'manifest.json'),
      JSON.stringify({
        jobId,
        kind: 'single',
        state: 'submitted',
        handle: { taskId: 't-1', submittedAt: 'x', requestFingerprint: 'fp' },
        requestFingerprint: 'fp',
        modelId: 'doubao-seedance-1-0-old',
        providerStyle: 'ark',
        providerBaseUrl: 'https://alice:old-secret@old-endpoint.example/v3?token=old-query',
        updatedAt: 'x',
      }),
    );

    const result = await tools
      .get('video_generate')!
      .execute('c1', { ...VALID_GENERATE_PARAMS, jobId }, undefined, undefined, fakeCtx(cwd));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/Restore the previous settings/);
    expect(result.content[0]!.text).toContain('https://old-endpoint.example/v3');
    expect(result.content[0]!.text).not.toContain('old-secret');
    expect(result.content[0]!.text).not.toContain('old-query');
  });

  it('resume refuses a legacy manifest without task identity (fail-closed)', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);

    const jobId = 'gen-legacy';
    const jobDir = join(cwd, '.video-gen', 'single', jobId);
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(
      join(jobDir, 'manifest.json'),
      JSON.stringify({
        jobId,
        kind: 'single',
        state: 'submitted',
        handle: { taskId: 't-1', submittedAt: 'x', requestFingerprint: 'fp' },
        requestFingerprint: 'fp',
        updatedAt: 'x',
      }),
    );

    const result = await tools
      .get('video_generate')!
      .execute('c1', { ...VALID_GENERATE_PARAMS, jobId }, undefined, undefined, fakeCtx(cwd));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/before task-identity freezing/);
  });

  it('resume accepts a call carrying only jobId (no prompt)', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);

    // No manifest on disk — reaching the "no resumable job" error proves the
    // prompt-less call passed structured-prompt validation into the resume path.
    const result = await tools
      .get('video_generate')!
      .execute('c1', { jobId: 'gen-nonexistent' }, undefined, undefined, fakeCtx(cwd));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/No resumable job found.*manifest is missing/i);
  });

  it('single-job resume refuses a job symlink that escapes the output directory', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);

    const jobId = 'gen-linked';
    const outside = join(cwd, 'outside-single');
    mkdirSync(outside, { recursive: true });
    const original = {
      jobId,
      kind: 'single',
      state: 'submitted',
      handle: { taskId: 't-1', submittedAt: 'x', requestFingerprint: 'fp' },
      requestFingerprint: 'fp',
      modelId: 'doubao-seedance-2-0-260128',
      providerStyle: 'ark',
      providerBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      updatedAt: 'x',
    };
    writeFileSync(join(outside, 'manifest.json'), JSON.stringify(original));
    mkdirSync(join(cwd, '.video-gen', 'single'), { recursive: true });
    symlinkSync(outside, join(cwd, '.video-gen', 'single', jobId), 'dir');

    const ac = new AbortController();
    ac.abort();
    const result = await tools
      .get('video_generate')!
      .execute('c1', { ...VALID_GENERATE_PARAMS, jobId }, ac.signal, undefined, fakeCtx(cwd));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/outside|refus/i);
    expect(JSON.parse(readFileSync(join(outside, 'manifest.json'), 'utf-8'))).toEqual(original);
  });

  it('video_render success records last-job via appendEntry', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);

    // prepare a job with one frame + a REAL mp4 for the concat step
    const frame = join(cwd, 'f.png');
    writeFileSync(frame, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const { createRequire } = await import('node:module');
    const { execFileSync } = await import('node:child_process');
    const ffmpegBin = createRequire(import.meta.url)('ffmpeg-static') as string;
    const realClip = join(cwd, 'real.mp4');
    execFileSync(ffmpegBin, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=red:size=64x64',
      '-t',
      '1',
      realClip,
    ]);
    const realBytes = (await import('node:fs')).readFileSync(realClip);
    const jobDir = join(cwd, '.video-gen', 'job-app');
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(
      join(jobDir, 'render-input.json'),
      JSON.stringify({
        shots: [{ id: 's1', prompt: { visuals: 'v1', action: 'm1' }, firstFramePath: frame }],
      }),
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === 'POST') {
          return new Response(JSON.stringify({ id: 'task-1' }), { status: 200 });
        }
        if (u.includes('/contents/generations/tasks/')) {
          return new Response(
            JSON.stringify({
              status: 'succeeded',
              content: { video_url: 'https://93.184.216.34/v.mp4' },
            }),
            { status: 200 },
          );
        }
        return new Response(new Uint8Array(realBytes), { status: 200 });
      }),
    );
    try {
      const result = await tools
        .get('video_render')!
        .execute(
          'c1',
          { renderSpecPath: join(jobDir, 'render-input.json') },
          undefined,
          undefined,
          fakeCtx(cwd),
        );
      expect(result.isError).toBeUndefined();
      const calls = mockPi.appendEntry.mock.calls.filter(
        (c: unknown[]) => c[0] === 'video-gen:last-job',
      );
      expect(calls.length).toBe(1);
      expect(calls[0]![1]).toMatchObject({ jobId: 'job-app', kind: 'render' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    'render',
    'compose',
  ])('refuses unauthorized %s specs before reading them', async (kind) => {
    const dir = join(cwd, '.video-gen', 'job');
    mkdirSync(dir, { recursive: true });
    const name = `${kind}-input.json`;
    const outside = join(cwd, name);
    const linked = join(dir, name);
    writeFileSync(outside, 'not JSON');
    symlinkSync(outside, linked);
    for (const path of [outside, linked]) {
      vi.mocked(readFile).mockClear();
      const result = await tools
        .get(`video_${kind}`)!
        .execute('denied', { [`${kind}SpecPath`]: path }, undefined, undefined, fakeCtx(cwd));
      expect(result.isError).toBe(true);
      expect(vi.mocked(readFile).mock.calls.map(([file]) => String(file))).not.toEqual(
        expect.arrayContaining([expect.stringContaining(name)]),
      );
      expect(result.content[0]?.text).toMatch(/must live under/);
    }
  });

  it('runs an all-local render without a model API key', async () => {
    const { createRequire } = await import('node:module');
    const { execFileSync } = await import('node:child_process');
    const ffmpeg = createRequire(import.meta.url)('ffmpeg-static') as string;
    const clip = join(cwd, 'local.mp4');
    execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=blue:size=64x64', '-t', '1', clip]);
    const jobDir = join(cwd, '.video-gen', 'local-job');
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(
      join(jobDir, 'render-input.json'),
      JSON.stringify({ shots: [{ id: 'local', videoPath: clip }] }),
    );
    const result = await tools
      .get('video_render')!
      .execute(
        'local',
        { renderSpecPath: join(jobDir, 'render-input.json') },
        undefined,
        undefined,
        fakeCtx(cwd),
      );
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain('Final video ready');
    expect(
      vi
        .mocked(readFile)
        .mock.calls.filter(([path]) =>
          String(path).endsWith(join('local-job', 'render-input.json')),
        ),
    ).toHaveLength(1);

    // A shared input file must not move the requesting job's lock, outputs or recovery state.
    const alias = join(cwd, '.video-gen', 'other-job');
    mkdirSync(alias);
    const renderSpecPath = join(alias, 'render-input.json');
    symlinkSync(join(jobDir, 'render-input.json'), renderSpecPath);
    const linked = await tools
      .get('video_render')!
      .execute('linked', { renderSpecPath }, undefined, undefined, fakeCtx(cwd));
    expect(linked.isError).toBeUndefined();
    expect(linked.details).toMatchObject({ jobId: 'other-job' });
    expect(JSON.parse(readFileSync(join(alias, 'manifest.json'), 'utf8')).jobId).toBe('other-job');
  });

  it('/video-gen doctor reports ffmpeg by source, not internal absolute paths', async () => {
    const ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('doctor', ctx);
    const text = notifiedText(ctx);
    expect(text).toMatch(/ffmpeg found \(source: (bundled|path|env)\)|ffmpeg not runnable/);
    expect(text).not.toContain('/node_modules/');
  });

  it('/video-gen doctor lists binary features and only the native text filters that are missing', async () => {
    const ffmpegPath = join(home, 'custom-ffmpeg');
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      ffmpegPath,
      [
        '#!/bin/sh',
        'if [ "$2" = "-encoders" ]; then echo " A....D aac"; echo " V....D libx264"; fi',
        'if [ "$2" = "-filters" ]; then echo " TSC overlay  VV->V"; echo " T.. drawtext  V->V"; fi',
        'exit 0',
      ].join('\n'),
    );
    chmodSync(ffmpegPath, 0o755);
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { ffmpegPath } }),
    );
    await startSession(cwd);

    const ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('doctor', ctx);
    const text = notifiedText(ctx);
    expect(text).toContain(
      'ffmpeg found (source: settings) — custom-ffmpeg; has: aac, libx264, overlay, drawtext; lacks: subtitles, ass',
    );
    expect(text).toContain('native FFmpeg filters unavailable: subtitles, ass —');
    expect(text).not.toContain(home);
  });

  it('does not expose a configured ffmpeg path in tool errors', async () => {
    const privatePath = join(home, 'private', 'ffmpeg');
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        'pi-video-gen': {
          ffmpegPath: privatePath,
          providers: { ark: { apiKey: 'k' } },
        },
      }),
    );
    await startSession(cwd);

    const jobDir = join(cwd, '.video-gen', 'missing');
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(
      join(jobDir, 'render-input.json'),
      JSON.stringify({ shots: [{ id: 'local', videoPath: join(cwd, 'clip.mp4') }] }),
    );

    const result = await tools
      .get('video_render')!
      .execute(
        'c1',
        { renderSpecPath: join(cwd, '.video-gen', 'missing', 'render-input.json') },
        undefined,
        undefined,
        fakeCtx(cwd),
      );

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('source: settings');
    expect(result.content[0]!.text).not.toContain(privatePath);
  });

  it('/video-gen models includes the active model capability table', async () => {
    const ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('models', ctx);
    const text = notifiedText(ctx);
    expect(text).toContain('Durations:');
    expect(text).toContain('Resolutions:');
    expect(text).toContain('Native audio:');
    expect(text).toContain('First+last frame:');
  });

  it('/video-gen doctor never follows a pre-placed output probe symlink', async () => {
    const outputDir = join(cwd, '.video-gen');
    const victim = join(cwd, 'victim.txt');
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(victim, 'precious');
    symlinkSync(victim, join(outputDir, '.doctor-probe'), 'file');

    await commands.get('video-gen')!.handler('doctor', fakeCtx(cwd));

    expect(readFileSync(victim, 'utf-8')).toBe('precious');
  });

  it('video_generate rejects fractional durations', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);
    const result = await tools
      .get('video_generate')!
      .execute(
        'c1',
        { ...VALID_GENERATE_PARAMS, durationSec: 4.5 },
        undefined,
        undefined,
        fakeCtx(cwd),
      );
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/whole number of seconds|integer number/);
  });

  it('single jobs freeze frame bytes: submit uses the snapshot, tamper refuses resume', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    const { writeFileSync, readFileSync } = await import('node:fs');
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);
    const frame = join(cwd, 'frame.png');
    const frameBytes = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.from('frame-bytes-v1'),
    ]);
    writeFileSync(frame, frameBytes);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === 'POST') {
          return new Response(JSON.stringify({ id: 'task-1' }), { status: 200 });
        }
        if (u.includes('/contents/generations/tasks/')) {
          return new Response(
            JSON.stringify({
              status: 'succeeded',
              content: { video_url: 'https://93.184.216.34/v.mp4' },
            }),
            { status: 200 },
          );
        }
        const header = Buffer.alloc(16);
        header.write('ftyp', 4, 'ascii');
        return new Response(new Uint8Array(header), { status: 200 });
      }),
    );
    try {
      const result = await tools
        .get('video_generate')!
        .execute(
          'c1',
          { prompt: { visuals: 'static wide shot', action: 'waves rolling' }, firstFrame: frame },
          undefined,
          undefined,
          fakeCtx(cwd),
        );
      expect(result.isError).toBeUndefined();

      // find the job dir created under .video-gen/single/
      const singleRoot = join(cwd, '.video-gen', 'single');
      const [jobId] = (await import('node:fs')).readdirSync(singleRoot);
      expect(jobId).toBeDefined();
      // snapshot exists inside the job and the SUBMIT used it, not the source
      const snap = join(singleRoot, jobId!, 'assets', 'first_frame.png');
      expect(readFileSync(snap)).toEqual(frameBytes);
      expect(
        JSON.parse(readFileSync(join(singleRoot, jobId!, 'input.json'), 'utf-8')).firstFramePath,
      ).toBe(realpathSync(snap));
      // manifest recorded the frozen hash
      const manifest = JSON.parse(readFileSync(join(singleRoot, jobId!, 'manifest.json'), 'utf-8'));
      expect(Object.keys(manifest.frameHashes ?? {})).toHaveLength(1);

      // put the job back into in-flight state (done would short-circuit as cached)
      const m2 = JSON.parse(readFileSync(join(singleRoot, jobId!, 'manifest.json'), 'utf-8'));
      m2.state = 'submitted';
      delete m2.videoPath;
      writeFileSync(join(singleRoot, jobId!, 'manifest.json'), JSON.stringify(m2));
      const { rmSync } = await import('node:fs');
      rmSync(join(singleRoot, jobId!, 'video.mp4'));
      // tamper with the snapshot → resume with jobId refuses
      writeFileSync(snap, 'tampered');
      const resume = await tools
        .get('video_generate')!
        .execute('c2', { ...VALID_GENERATE_PARAMS, jobId }, undefined, undefined, fakeCtx(cwd));
      expect(resume.isError).toBe(true);
      expect(resume.content[0]!.text).toMatch(/no longer trustworthy/);
      expect(resume.structuredContent).toHaveProperty('state');
      expect(resume.structuredContent).toHaveProperty('taskId', 'task-1');

      // A validation failure must release the lock for a later resume.
      writeFileSync(snap, frameBytes);
      const restored = await tools
        .get('video_generate')!
        .execute('c3', { jobId }, undefined, undefined, fakeCtx(cwd));
      expect(restored.isError).toBeUndefined();
      expect(restored.details?.taskId).toBe('task-1');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('single-job resume rejects a changed input snapshot before polling', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);
    const interrupted = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          interrupted.abort();
          return Response.json({ id: 'task-frozen-input' });
        }
        throw new Error('unexpected fetch');
      }),
    );
    const first = await tools
      .get('video_generate')!
      .execute('c1', VALID_GENERATE_PARAMS, interrupted.signal, undefined, fakeCtx(cwd));
    const jobId = String(first.details?.jobId);
    const inputPath = join(cwd, '.video-gen', 'single', jobId, 'input.json');
    const input = JSON.parse(readFileSync(inputPath, 'utf-8'));
    writeFileSync(inputPath, JSON.stringify({ ...input, prompt: 'tampered prompt' }));

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/tasks/')
          ? Response.json({
              status: 'succeeded',
              content: { video_url: 'https://93.184.216.34/video.mp4' },
            })
          : new Response(Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])),
      ),
    );
    try {
      const resumed = await tools
        .get('video_generate')!
        .execute('c2', { ...VALID_GENERATE_PARAMS, jobId }, undefined, undefined, fakeCtx(cwd));

      expect(resumed.isError).toBe(true);
      expect(resumed.content[0]!.text).toMatch(/frozen input|request identity/i);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('resume on a done single job returns the cached clip without any network call', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);

    const jobId = 'gen-done-job';
    const jobDir = join(cwd, '.video-gen', 'single', jobId);
    mkdirSync(jobDir, { recursive: true });
    const videoPath = join(jobDir, 'video.mp4');
    const clip = Buffer.from('0000ftypcached');
    writeFileSync(videoPath, clip);
    const oldPath = join(cwd, 'old-video.mp4');
    writeFileSync(oldPath, clip);
    writeFileSync(
      join(jobDir, 'manifest.json'),
      JSON.stringify({
        jobId,
        kind: 'single',
        state: 'done',
        handle: { taskId: 't-1', submittedAt: 'x', requestFingerprint: 'fp' },
        requestFingerprint: 'fp',
        videoPath: oldPath,
        modelId: 'doubao-seedance-2-0-260128',
        providerStyle: 'ark',
        providerBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        updatedAt: 'x',
      }),
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network must not be touched');
      }),
    );
    try {
      const result = await tools
        .get('video_generate')!
        .execute('c1', { ...VALID_GENERATE_PARAMS, jobId }, undefined, undefined, fakeCtx(cwd));
      expect(result.isError).toBeUndefined();
      expect(result.content[0]!.text).toContain('already rendered');
      expect(result.structuredContent).toHaveProperty('state', 'done');
      expect(result.structuredContent).toHaveProperty('qcStatus', 'not_performed');
      expect(
        Value.Check(tools.get('video_generate')!.outputSchema as never, result.structuredContent),
      ).toBe(true);
      expect(result.details?.videoPath).toBe(realpathSync(videoPath));
      writeFileSync(videoPath, 'user content');
      const invalid = await tools
        .get('video_generate')!
        .execute('invalid', { jobId }, undefined, undefined, fakeCtx(cwd));
      expect(invalid.isError).toBe(true);
      expect(readFileSync(videoPath, 'utf8')).toBe('user content');
      rmSync(videoPath);
      symlinkSync(oldPath, videoPath);
      const unsafe = await tools
        .get('video_generate')!
        .execute('link', { jobId }, undefined, undefined, fakeCtx(cwd));
      expect(unsafe.isError).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }

    // failed job refuses
    writeFileSync(
      join(jobDir, 'manifest.json'),
      JSON.stringify({
        jobId,
        kind: 'single',
        state: 'failed',
        handle: { taskId: 't-1', submittedAt: 'x', requestFingerprint: 'fp' },
        requestFingerprint: 'fp',
        modelId: 'doubao-seedance-2-0-260128',
        providerStyle: 'ark',
        providerBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        updatedAt: 'x',
      }),
    );
    const failed = await tools
      .get('video_generate')!
      .execute('c2', { ...VALID_GENERATE_PARAMS, jobId }, undefined, undefined, fakeCtx(cwd));
    expect(failed.isError).toBe(true);
    expect(failed.content[0]!.text).toMatch(/failed permanently/);
  });

  it('keeps a downloaded-task handle resumable after a transient download failure', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);
    let downloads = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return Response.json({ id: 'task-resume' });
        if (url.includes('/tasks/')) {
          return Response.json({
            status: 'succeeded',
            content: { video_url: 'https://93.184.216.34/video.mp4' },
          });
        }
        downloads++;
        if (downloads === 1) return new Response('', { status: 503 });
        return new Response(Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]), {
          status: 200,
        });
      }),
    );
    try {
      const first = await tools
        .get('video_generate')!
        .execute('c1', VALID_GENERATE_PARAMS, undefined, undefined, fakeCtx(cwd));
      expect(first.isError).toBe(true);
      const jobId = String(first.details?.jobId);
      const manifestPath = join(cwd, '.video-gen', 'single', jobId, 'manifest.json');
      expect(JSON.parse(readFileSync(manifestPath, 'utf-8'))).toMatchObject({
        state: 'polling_stopped',
        handle: { taskId: 'task-resume' },
      });

      const resumed = await tools
        .get('video_generate')!
        .execute('c2', { ...VALID_GENERATE_PARAMS, jobId }, undefined, undefined, fakeCtx(cwd));
      expect(resumed.isError).toBeUndefined();
      expect(resumed.content[0]!.text).toContain('Video clip ready');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('collects a paid loopling clip after a failed download without submitting again', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        'pi-video-gen': {
          defaultModel: 'loopling/happywan',
          providers: { loopling: { apiKey: 'k' } },
        },
      }),
    );
    await startSession(cwd);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(join(cwd, 'frame.png'), png);
    const id = 'vgen_3f0c9a52-7d41-4e8b-9a6e-5b1c2d3e4f50';
    const submits: Record<string, unknown>[] = [];
    let downloads = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === 'https://loopling.ai/v1/files') {
          return Response.json({ id: 'file_0123456789abcdef0123456789abcdef' }, { status: 201 });
        }
        if (init?.method === 'POST') {
          submits.push(JSON.parse(String(init.body)));
          return Response.json({ id, status: 'queued' }, { status: 202 });
        }
        if (url === `https://loopling.ai/v1/video/generations/${id}`) {
          const video = { url: 'https://93.184.216.34/clip.mp4?signature=one' };
          return Response.json({ id, status: 'succeeded', video });
        }
        expect(new Headers(init?.headers).has('authorization')).toBe(false);
        if (++downloads === 1) return new Response('', { status: 503 });
        return new Response(Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]));
      }),
    );
    try {
      const generate = tools.get('video_generate')!;
      const stopped = await generate.execute(
        'c1',
        { ...VALID_GENERATE_PARAMS, firstFrame: 'frame.png', durationSec: 2 },
        undefined,
        undefined,
        fakeCtx(cwd),
      );
      expect(stopped.content[0]?.text).toContain('HTTP 503');
      expect(stopped.details).toMatchObject({ state: 'polling_stopped', taskId: id });

      const { jobId } = stopped.details!;
      const resumed = await generate.execute('c2', { jobId }, undefined, undefined, fakeCtx(cwd));
      expect(resumed.isError, resumed.content[0]?.text).toBeUndefined();
      expect(submits).toHaveLength(1);
      expect(submits[0]).toMatchObject({
        model: 'happywan',
        duration: 2,
        resolution: '720p',
        aspect_ratio: 'adaptive',
        first_frame_url: 'file_0123456789abcdef0123456789abcdef',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('blocks overlapping single resumes and adoption while verifying a frame', async () => {
    const agent = join(home, '.pi', 'agent');
    mkdirSync(agent, { recursive: true });
    writeFileSync(
      join(agent, 'settings.json'),
      JSON.stringify({
        'pi-video-gen': { providers: { ark: { apiKey: 'fixture' } } },
      }),
    );
    await startSession(cwd);
    const ctx = fakeCtx(cwd);
    const frame = join(cwd, 'frame.png');
    writeFileSync(frame, Buffer.from('89504e470d0a1a0a', 'hex'));
    const generate = tools.get('video_generate')!;
    const recover = commands.get('video-gen')!.handler;
    const fetch = vi.fn(async (_url: string, init: RequestInit) =>
      init.method === 'POST' ? Response.json({}) : new Response(null, { status: 404 }),
    );
    vi.stubGlobal('fetch', fetch);
    try {
      const seed = await generate.execute(
        'seed',
        { ...VALID_GENERATE_PARAMS, firstFrame: frame },
        undefined,
        undefined,
        ctx,
      );
      const jobId = String(seed.details?.jobId);
      const adopt = (id: string) => recover(`recover ${jobId} adopt ${id}`, ctx);
      const resume = (id: string) => generate.execute(id, { jobId }, undefined, undefined, ctx);
      await adopt('old');
      // Re-enter both public paths while the first resume is awaiting its frame.
      let overlap = '';
      vi.mocked(readFile).mockImplementationOnce(async (path, options) => {
        const second = await resume('second');
        overlap = second.content[0]!.text;
        await adopt('corrected');
        return readFile(path, options);
      });
      const first = await resume('first');
      expect(overlap).toMatch(/already running/i);
      expect(notifiedText(ctx)).toMatch(/already running/i);
      expect(first.structuredContent).toMatchObject({ state: 'ambiguous', taskId: 'old' });

      await adopt('corrected');
      const path = join(cwd, '.video-gen', 'single', jobId, 'manifest.json');
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
        state: 'submitted',
        handle: { taskId: 'corrected' },
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[1]![0]).toMatch(/tasks\/old$/);
    } finally {
      vi.mocked(readFile).mockReset();
      vi.unstubAllGlobals();
    }
  });

  it('parks a single task as ambiguous when inspect returns 404', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === 'POST'
          ? Response.json({ id: 'task-not-indexed' })
          : new Response('', { status: 404 }),
      ),
    );
    try {
      const result = await tools
        .get('video_generate')!
        .execute('c1', VALID_GENERATE_PARAMS, undefined, undefined, fakeCtx(cwd));
      const jobId = String(result.details?.jobId);
      const manifest = JSON.parse(
        readFileSync(join(cwd, '.video-gen', 'single', jobId, 'manifest.json'), 'utf-8'),
      );

      expect(result.isError).toBe(true);
      expect(manifest).toMatchObject({
        state: 'ambiguous',
        handle: { taskId: 'task-not-indexed' },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('bounds external task metadata in tool details', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);
    const hugeTaskId = 't'.repeat(10_000);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return Response.json({ id: hugeTaskId });
        if (url.includes('/tasks/')) {
          return Response.json({
            status: 'succeeded',
            content: { video_url: 'https://93.184.216.34/video.mp4' },
          });
        }
        return new Response(Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]), {
          status: 200,
        });
      }),
    );
    try {
      const result = await tools
        .get('video_generate')!
        .execute('c1', VALID_GENERATE_PARAMS, undefined, undefined, fakeCtx(cwd));
      expect(Buffer.byteLength(JSON.stringify(result.details))).toBeLessThanOrEqual(2 * 1024);
      expect(result.details).toEqual({ truncated: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses provider cancellation for a cancelled single-clip task', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({
        'pi-video-gen': {
          defaultModel: 'happyhorse-1.1',
          providers: { dashscope: { apiKey: 'k' } },
        },
      }),
    );
    await startSession(cwd);
    const controller = new AbortController();
    let submits = 0;
    let cancelSignal: AbortSignal | null | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('video-synthesis')) {
          submits++;
          controller.abort();
          return Response.json({ output: { task_id: 'd-1' } });
        }
        if (url.endsWith('/cancel')) {
          cancelSignal = init?.signal;
          return new Response('', { status: 200 });
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    try {
      const stopped = await tools
        .get('video_generate')!
        .execute('stop', VALID_GENERATE_PARAMS, AbortSignal.abort(), undefined, fakeCtx(cwd));
      expect(stopped.isError).toBe(true);
      expect(submits).toBe(0);
      const result = await tools
        .get('video_generate')!
        .execute('c1', VALID_GENERATE_PARAMS, controller.signal, undefined, fakeCtx(cwd));
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain('was cancelled');
      expect(cancelSignal?.aborted).toBe(false);
      const manifest = JSON.parse(
        readFileSync(
          join(cwd, '.video-gen', 'single', String(result.details?.jobId), 'manifest.json'),
          'utf-8',
        ),
      );
      expect(manifest.state).toBe('failed');
      expect(manifest.handle).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('stores a sanitized provider reason without writing it to stderr or the tool result', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);
    const providerReason = 'rejected secret-prompt https://signed.example/v?token=abc';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === 'POST'
          ? Response.json({ id: 'failed-task' })
          : Response.json({ status: 'failed', error: { message: providerReason } }),
      ),
    );
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await tools
        .get('video_generate')!
        .execute('c1', VALID_GENERATE_PARAMS, undefined, undefined, fakeCtx(cwd));
      const logged = stderr.mock.calls.flat().join('\n');
      expect(logged).not.toContain('secret-prompt');
      expect(logged).not.toContain('token=abc');
      expect(result.content[0]!.text).toContain('Cause:');
      expect(result.content[0]!.text).toContain('rejected secret-prompt');
      const manifest = JSON.parse(
        readFileSync(
          join(cwd, '.video-gen', 'single', String(result.details?.jobId), 'manifest.json'),
          'utf-8',
        ),
      );
      expect(manifest.error).toBe('rejected secret-prompt <url>');
    } finally {
      stderr.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('keeps recovery jobId in details and renders Cause when provider error body exceeds 2048 bytes', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);
    const largeErrorBody = `{"error":{"message":"${'upstream-detail '.repeat(220)}"}}`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(largeErrorBody, { status: 400 })),
    );
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await tools
        .get('video_generate')!
        .execute('c-long', VALID_GENERATE_PARAMS, undefined, undefined, fakeCtx(cwd));
      expect(result.isError).toBe(true);
      expect(result.details).toHaveProperty('jobId');
      expect(result.details).not.toEqual({ truncated: true });
      expect(result.content[0]!.text).toContain('Cause:');
      expect(result.content[0]!.text).toContain('upstream-detail');
    } finally {
      stderr.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('/video-gen compose runs C0 end-to-end with real clips', async () => {
    const { execFileSync } = await import('node:child_process');
    const { createRequire } = await import('node:module');
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const ffmpegBin = createRequire(import.meta.url)('ffmpeg-static') as string;

    const projectDir = join(cwd, 'Project With Spaces');
    const clipsDir = join(projectDir, 'clips');
    mkdirSync(clipsDir, { recursive: true });
    const mk = (name: string) => {
      const p = join(clipsDir, name);
      execFileSync(ffmpegBin, [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=red:size=64x64',
        '-t',
        '1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        p,
      ]);
      return p;
    };
    const a = mk('a.mp4');
    const b = mk('b.mp4');

    const jobDir = join(projectDir, '.video-gen', 'job-compose');
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(
      join(jobDir, 'compose-input.json'),
      JSON.stringify({
        clips: [
          { id: 'c1', path: a },
          { id: 'c2', path: b },
        ],
        output: { mode: 'copy' },
      }),
    );

    const ctx = fakeCtx(projectDir);
    await commands.get('video-gen')!.handler(`compose ${join(jobDir, 'compose-input.json')}`, ctx);
    const text = notifiedText(ctx);
    expect(text).toContain('Final video ready');
    expect(text).toContain('2 clips');
    expect(mockPi.appendEntry).toHaveBeenCalledWith(
      'video-gen:last-job',
      expect.objectContaining({ jobId: 'job-compose', kind: 'compose' }),
    );
  });

  it('/video-gen recover lists, resets, and adopts ambiguous shots', async () => {
    const jobDir = join(cwd, '.video-gen', 'job-rec');
    mkdirSync(jobDir, { recursive: true });
    const h64 = 'a'.repeat(64);
    writeFileSync(
      join(jobDir, 'manifest.json'),
      JSON.stringify({
        jobId: 'job-rec',
        kind: 'render',
        state: 'polling_stopped',
        specFingerprint: 'fp',
        frameHashes: { 'shots/s1/first_frame.png': h64, 'shots/s2/first_frame.png': h64 },
        shots: {
          s1: { state: 'ambiguous' },
          s2: { state: 'pending' },
          s3: { state: 'cancelled', error: 'cancelled remotely', attempt: 2 },
          adopt: { state: 'ambiguous' },
        },
        updatedAt: 'x',
      }),
    );

    // list
    let ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('recover job-rec', ctx);
    expect(notifiedText(ctx)).toContain('s1');
    expect(notifiedText(ctx)).toContain('reset');
    expect(notifiedText(ctx)).toContain('adopt');

    expect(notifiedText(ctx)).toContain('recover job-rec s3 reset');
    await commands.get('video-gen')!.handler('recover job-rec s3 reset', ctx);
    await commands.get('video-gen')!.handler('recover job-rec adopt reset', ctx);
    // reset
    ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('recover job-rec s1 reset', ctx);
    const afterReset = JSON.parse(
      (await import('node:fs')).readFileSync(join(jobDir, 'manifest.json'), 'utf-8'),
    );
    expect(afterReset.shots.s1).toEqual({ state: 'pending', attempt: 1 });
    expect(afterReset.shots.adopt.state).toBe('pending');
    expect(afterReset.shots.s3).toEqual({ state: 'pending', attempt: 2 });
    expect(notifiedText(ctx)).toContain('reset to pending');

    // adopt
    ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('recover job-rec s2 adopt task-9', ctx);
    expect(notifiedText(ctx)).toContain('not ambiguous'); // s2 is pending, not ambiguous

    // set back to ambiguous then adopt
    writeFileSync(
      join(jobDir, 'manifest.json'),
      JSON.stringify({ ...afterReset, shots: { ...afterReset.shots, s1: { state: 'ambiguous' } } }),
    );
    ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('recover job-rec s1 adopt task-9', ctx);
    const afterAdopt = JSON.parse(
      (await import('node:fs')).readFileSync(join(jobDir, 'manifest.json'), 'utf-8'),
    );
    expect(afterAdopt.shots.s1.state).toBe('submitted');
    expect(afterAdopt.shots.s1.handle.taskId).toBe('task-9');
    expect(notifiedText(ctx)).toContain('task-9');

    // unknown job
    ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('recover no-such-job', ctx);
    expect(notifiedText(ctx)).toContain('No render job found');
  });

  it('targets only the requested nested render when two jobs share an ID', async () => {
    const root = join(cwd, '.video-gen');
    const top = join(root, 'demo');
    const parent = process.platform === 'win32' ? 'my campaign' : 'campaign 12:30';
    const nested = join(root, parent, 'demo');
    const key = `${encodeURIComponent(parent)}/demo`;
    const manifest = JSON.stringify({
      jobId: 'demo',
      kind: 'render',
      state: 'polling_stopped',
      specFingerprint: 'fp',
      frameHashes: {},
      shots: { s1: { state: 'ambiguous' } },
      updatedAt: 'x',
    });
    for (const dir of [top, nested]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'manifest.json'), manifest);
    }
    const recover = commands.get('video-gen')!.handler;
    const ctx = fakeCtx(cwd);
    await recover(`recover ${key}`, ctx);
    expect(notifiedText(ctx)).toContain(`recover ${key} s1 reset`);
    await recover(`recover ${key} s1 adopt paid-1`, ctx);
    const read = (dir: string) => readFileSync(join(dir, 'manifest.json'), 'utf8');
    expect(JSON.parse(read(nested)).shots.s1.handle.taskId).toBe('paid-1');
    await recover('recover my%20campaign/../demo s1 reset', ctx);
    expect(read(top)).toBe(manifest);
  });

  it('returns recovery details for a render at the configured output root', async () => {
    const root = join(cwd, 'videos');
    mkdirSync(root);
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { outputDir: 'videos' } }),
    );
    await startSession(cwd);
    writeFileSync(
      join(root, 'manifest.json'),
      JSON.stringify({
        jobId: 'videos',
        kind: 'render',
        state: 'polling_stopped',
        specFingerprint: 'fp',
        frameHashes: {},
        shots: { s1: { state: 'ambiguous' } },
        updatedAt: 'x',
      }),
    );
    const ctx = fakeCtx(cwd);
    const result = await tools
      .get('video_render')!
      .execute(
        'resume',
        { renderSpecPath: join(root, 'render-input.json') },
        undefined,
        undefined,
        ctx,
      );
    expect(result.structuredContent).toMatchObject({ jobId: 'videos', recoveryPath: '.' });
    await commands.get('video-gen')!.handler('recover .', ctx);
    expect(notifiedText(ctx)).toContain('recover . s1 reset');
  });

  it('/video-gen recover refuses a job symlink that escapes the output directory', async () => {
    const outside = join(cwd, 'outside-job');
    mkdirSync(outside, { recursive: true });
    const original = {
      jobId: 'job-link',
      kind: 'render',
      state: 'polling_stopped',
      specFingerprint: 'fp',
      frameHashes: { 'shots/s1/first_frame.png': 'a'.repeat(64) },
      shots: { s1: { state: 'ambiguous' } },
      updatedAt: 'x',
    };
    writeFileSync(join(outside, 'manifest.json'), JSON.stringify(original));
    mkdirSync(join(cwd, '.video-gen'), { recursive: true });
    symlinkSync(outside, join(cwd, '.video-gen', 'job-link'), 'dir');

    const ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler('recover job-link s1 reset', ctx);
    expect(notifiedText(ctx)).toMatch(/outside|refus/i);
    expect(JSON.parse(readFileSync(join(outside, 'manifest.json'), 'utf-8'))).toEqual(original);
  });

  it('/video-gen recover refuses to mutate a job while video_render holds its lock', async () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFileSync(
      join(home, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ 'pi-video-gen': { providers: { ark: { apiKey: 'k' } } } }),
    );
    await startSession(cwd);
    const f1 = join(cwd, 'f1.png');
    const f2 = join(cwd, 'f2.png');
    writeFileSync(f1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    writeFileSync(f2, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const jobDir = join(cwd, '.video-gen', 'job-lock');
    const specPath = join(jobDir, 'render-input.json');
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(
      specPath,
      JSON.stringify({
        shots: [
          { id: 's1', prompt: { visuals: 'v1', action: 'one' }, firstFramePath: f1 },
          { id: 's2', prompt: { visuals: 'v2', action: 'two' }, firstFramePath: f2 },
        ],
      }),
    );

    let phase: 'seed' | 'hold' = 'seed';
    let inspectStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      inspectStarted = resolve;
    });
    let releaseInspect!: (response: Response) => void;
    const heldInspect = new Promise<Response>((resolve) => {
      releaseInspect = resolve;
    });
    const succeeded = () =>
      new Response(
        JSON.stringify({
          status: 'succeeded',
          content: { video_url: 'https://93.184.216.34/v.mp4' },
        }),
        { status: 200 },
      );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === 'POST') {
          const body = String(init.body);
          return new Response(JSON.stringify(body.includes('one') ? { id: 'task-1' } : {}), {
            status: 200,
          });
        }
        if (u.includes('/contents/generations/tasks/')) {
          if (phase === 'seed') return succeeded();
          inspectStarted();
          return heldInspect;
        }
        const mp4 = Buffer.alloc(16);
        mp4.write('ftyp', 4, 'ascii');
        return new Response(new Uint8Array(mp4), { status: 200 });
      }),
    );
    try {
      const seed = await tools
        .get('video_render')!
        .execute('seed', { renderSpecPath: specPath }, undefined, undefined, fakeCtx(cwd));
      expect(seed.isError).toBe(true);
      const manifest = JSON.parse(readFileSync(join(jobDir, 'manifest.json'), 'utf-8'));
      manifest.shots.s1.state = 'submitted';
      writeFileSync(join(jobDir, 'manifest.json'), JSON.stringify(manifest));

      phase = 'hold';
      const running = tools
        .get('video_render')!
        .execute('run', { renderSpecPath: specPath }, undefined, undefined, fakeCtx(cwd));
      await started;

      const ctx = fakeCtx(cwd);
      await commands.get('video-gen')!.handler('recover job-lock s2 reset', ctx);
      expect(notifiedText(ctx)).toMatch(/already running/i);

      releaseInspect(succeeded());
      await running;
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('/video-gen usage lists recover and render', async () => {
    const ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler(undefined, ctx);
    const text = notifiedText(ctx);
    expect(text).toContain('recover');
    expect(text).toContain('render');
  });

  it('/video-gen with no args prints usage', async () => {
    const ctx = fakeCtx(cwd);
    await commands.get('video-gen')!.handler(undefined, ctx);
    expect(notifiedText(ctx)).toContain('/video-gen generate');
  });
});
