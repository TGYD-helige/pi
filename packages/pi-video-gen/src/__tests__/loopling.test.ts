import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveProvider } from '../config.js';
import { AmbiguousSubmitError, RemoteTaskNotFoundError, VideoGenError } from '../errors.js';
import { adapter as looplingAdapter } from '../providers/loopling.js';
import { CancelledError, pollTask } from '../task.js';
import type { GenerateVideoParams } from '../types.js';

const suiteDir = mkdtempSync(join(tmpdir(), 'pi-video-gen-loopling-'));
const first = join(suiteDir, 'first_frame.png');
const last = join(suiteDir, 'last_frame.png');

const API = 'https://loopling.ai/v1';
const TASK_ID = 'vgen_3f0c9a52-7d41-4e8b-9a6e-5b1c2d3e4f50';
const FIRST_ID = 'file_0123456789abcdef0123456789abcdef';
const LAST_ID = 'file_fedcba9876543210fedcba9876543210';

const provider = resolveProvider(
  { providers: { loopling: { apiKey: 'test-key', baseUrl: API } } },
  'loopling',
);
const handle = { taskId: TASK_ID, submittedAt: '', requestFingerprint: '' };
const params: GenerateVideoParams = {
  prompt: 'waves',
  durationSec: 5,
  resolution: '720p',
  aspectRatio: '16:9',
  generateAudio: true,
};
const queued = {
  id: TASK_ID,
  object: 'video.generation',
  status: 'queued',
  model: 'happywan',
  created_at: '2026-12-23T08:00:00.000Z',
  ink_reserved: 26,
  estimated_seconds: 138,
  deadline_at: '2026-12-23T08:30:00.000Z',
};

type Call = { url: string; init: RequestInit; headers: Headers };

/** Records every request; `answer` gets the request and how many reached that URL before it. */
function api(answer: (call: Call, earlier: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: unknown, init: RequestInit = {}) => {
    const call = { url: String(input), init, headers: new Headers(init.headers) };
    const earlier = calls.filter((c) => c.url === call.url).length;
    calls.push(call);
    return answer(call, earlier);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const refusal = (status: number, type: string, code: string, message: string) =>
  Response.json({ error: { type, code, message, request_id: 'req_1' } }, { status });
const accepted = () => Response.json(queued, { status: 202 });
const bodyOf = (call: Call | undefined) => JSON.parse(String(call?.init.body));

beforeEach(() => {
  vi.useFakeTimers();
  mkdirSync(suiteDir, { recursive: true });
  writeFileSync(first, 'first');
  writeFileSync(last, 'last');
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(suiteDir, { recursive: true, force: true });
});

describe('looplingAdapter.submit', () => {
  it('sends a text request with one random idempotency key and refuses redirects', async () => {
    const { calls, fetchImpl } = api(accepted);
    const result = await looplingAdapter.submit(provider, 'loopling/happywan', params, fetchImpl);
    await looplingAdapter.submit(provider, 'loopling/happywan', params, fetchImpl);

    expect(result.taskId).toBe(TASK_ID);
    expect(calls[0]).toMatchObject({
      url: `${API}/video/generations`,
      init: { method: 'POST', redirect: 'error' },
    });
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer test-key');
    expect(bodyOf(calls[0])).toEqual({
      model: 'happywan',
      prompt: 'waves',
      duration: 5,
      resolution: '720p',
      aspect_ratio: '16:9',
      generate_audio: true,
      metadata: { client: 'pi-video-gen' },
    });
    const keys = calls.map((call) => call.headers.get('idempotency-key'));
    expect(keys[0]).toMatch(/^[\w-]{36}$/);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it.each([
    ['loopling/seedance-2.5', undefined],
    ['loopling/happywan', 'adaptive'],
    ['loopling/kling-4.5', '16:9'],
  ])('uploads both frames for %s and lets them set the shape where they can', async (model, ratio) => {
    const { calls, fetchImpl } = api((call, earlier) =>
      call.url.endsWith('/files')
        ? Response.json({ id: earlier ? LAST_ID : FIRST_ID, object: 'file' }, { status: 201 })
        : accepted(),
    );
    const frames = { ...params, firstFramePath: first, lastFramePath: last };
    await looplingAdapter.submit(provider, model, frames, fetchImpl);

    expect(calls.map((call) => call.url.slice(API.length))).toEqual([
      '/files',
      '/files',
      '/video/generations',
    ]);
    const file = (calls[0]?.init.body as FormData).get('file') as File;
    expect(await file.text()).toBe('first');
    expect(bodyOf(calls[2])).toMatchObject({ first_frame_url: FIRST_ID, last_frame_url: LAST_ID });
    expect(bodyOf(calls[2]).aspect_ratio).toBe(ratio);
  });

  it('uploads one frame at a time when clips are submitted together', async () => {
    vi.useRealTimers();
    let open = 0;
    let most = 0;
    const { fetchImpl } = api(async (call) => {
      if (!call.url.endsWith('/files')) return accepted();
      most = Math.max(most, ++open);
      await new Promise((done) => setTimeout(done, 5));
      open--;
      return Response.json({ id: FIRST_ID }, { status: 201 });
    });
    const frames = { ...params, firstFramePath: first, lastFramePath: last };
    await Promise.all(
      [1, 2, 3].map(() => looplingAdapter.submit(provider, 'happywan', frames, fetchImpl)),
    );
    expect(most).toBe(1);
  });

  it('times out a stalled upload and lets the next clip through', async () => {
    const deadline = new AbortController();
    const { calls, fetchImpl } = api(({ url, init }, earlier) => {
      if (!url.endsWith('/files')) return accepted();
      if (earlier) return Response.json({ id: FIRST_ID });
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    });
    const submit = (signal?: AbortSignal) =>
      looplingAdapter.submit(
        provider,
        'happywan',
        { ...params, firstFramePath: first },
        fetchImpl,
        signal,
      );
    const stalled = submit(deadline.signal).catch((error) => error);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const next = submit();
    deadline.abort(new DOMException('Timed out', 'TimeoutError'));
    expect(await stalled).toMatchObject({
      message: expect.stringMatching(/timed out/i),
      errorCategory: 'timeout',
    });
    expect((await next).taskId).toBe(TASK_ID);
  });

  it('lets a cancelled clip leave the upload queue while another upload runs', async () => {
    let finish = () => {};
    const { calls, fetchImpl } = api((call) =>
      call.url.endsWith('/files')
        ? new Promise<Response>((done) => {
            finish = () => done(Response.json({ id: FIRST_ID }, { status: 201 }));
          })
        : accepted(),
    );
    const controller = new AbortController();
    const submit = (signal?: AbortSignal) => {
      const frame = { ...params, firstFramePath: first };
      return looplingAdapter.submit(provider, 'happywan', frame, fetchImpl, signal);
    };
    const running = submit();
    const waiting = submit(controller.signal);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    controller.abort();
    await expect(waiting).rejects.toThrow(CancelledError);

    finish();
    expect((await running).taskId).toBe(TASK_ID);
    expect(calls.map((call) => call.url.slice(API.length))).toEqual([
      '/files',
      '/video/generations',
    ]);
  });

  it('reports a refused frame before any clip is submitted', async () => {
    const { calls, fetchImpl } = api(() =>
      refusal(415, 'invalid_request_error', 'unsupported_file_type', 'Send a JPEG, PNG or WebP.'),
    );
    const failing = { ...params, firstFramePath: first };
    const error = await looplingAdapter
      .submit(provider, 'happywan', failing, fetchImpl)
      .catch((e) => e);
    expect(error).not.toBeInstanceOf(AmbiguousSubmitError);
    expect(error.message).toContain('frame upload failed with HTTP 415');
    expect(error.upstreamMessage).toContain('Send a JPEG, PNG or WebP.');
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['a lost connection', () => Promise.reject(new TypeError('fetch failed'))],
    ['a gateway page', () => new Response('<html>Bad gateway</html>', { status: 502 })],
    ['a server error', () => refusal(500, 'server_error', 'internal_error', 'Something failed.')],
    [
      'a simultaneous submit',
      () => refusal(409, 'invalid_request_error', 'idempotency_conflict', 'Send it again.'),
    ],
    ['an oversized success', () => Response.json({ id: TASK_ID, extra: 'x'.repeat(100_000) })],
    ['a 2xx without an id', () => new Response('', { status: 202 })],
  ])('repeats the same request under the same key after %s', async (_name, unclear) => {
    const { calls, fetchImpl } = api((_call, earlier) => (earlier ? accepted() : unclear()));
    const submit = looplingAdapter.submit(provider, 'happywan', params, fetchImpl);
    await vi.runAllTimersAsync();
    expect((await submit).taskId).toBe(TASK_ID);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.init.body).toBe(calls[0]?.init.body);
    expect(calls[1]?.headers.get('idempotency-key')).toBe(calls[0]?.headers.get('idempotency-key'));
  });

  it.each([
    ['unclear', () => new Response('', { status: 504 })],
    ['refused', () => refusal(429, 'rate_limit_error', 'rate_limit_exceeded', 'Slow down.')],
  ])('parks the job, naming its key, when every repeat is %s', async (_name, repeat) => {
    const { calls, fetchImpl } = api((_call, earlier) =>
      earlier ? repeat() : Promise.reject(new TypeError('fetch failed')),
    );
    const submit = looplingAdapter
      .submit(provider, 'happywan', params, fetchImpl)
      .catch((error) => error);
    await vi.runAllTimersAsync();
    const error = await submit;
    expect(error).toBeInstanceOf(AmbiguousSubmitError);
    expect(calls).toHaveLength(3);
    expect(error.logSummary).toContain(calls[0]?.headers.get('idempotency-key'));
  });

  it('does not repeat a request that was cancelled in flight', async () => {
    const controller = new AbortController();
    const { calls, fetchImpl } = api(
      ({ init }) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const submit = looplingAdapter
      .submit(provider, 'happywan', params, fetchImpl, controller.signal)
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await submit).toBeInstanceOf(AmbiguousSubmitError);
    expect(calls).toHaveLength(1);
  });

  it.each([
    [400, 'invalid_request_error', 'invalid_duration', 'duration must be between 2 and 45'],
    [402, 'insufficient_ink_error', 'insufficient_ink', 'This clip needs $0.35.'],
    [429, 'rate_limit_error', 'concurrency_limit', 'Up to 20 generations run at once.'],
    [503, 'provider_error', 'provider_unavailable', 'happywan is temporarily unavailable.'],
  ])('takes a refusal (HTTP %i) as final', async (status, type, code, message) => {
    const { calls, fetchImpl } = api(() => refusal(status, type, code, message));
    const error = await looplingAdapter
      .submit(provider, 'happywan', params, fetchImpl)
      .catch((e) => e);
    expect(error).toBeInstanceOf(VideoGenError);
    expect(error).not.toBeInstanceOf(AmbiguousSubmitError);
    expect(error.upstreamMessage).toContain(message);
    expect(calls).toHaveLength(1);
  });

  it.each([
    [{ lastFramePath: last }, /requires a first frame/],
    [{ referenceImagePaths: [first] }, /not supported on loopling/],
  ])('refuses unsupported inputs before any request', async (extra, message) => {
    const { calls, fetchImpl } = api(accepted);
    await expect(
      looplingAdapter.submit(provider, 'happywan', { ...params, ...extra }, fetchImpl),
    ).rejects.toThrow(message);
    expect(calls).toHaveLength(0);
  });
});

describe('looplingAdapter.inspect', () => {
  const inspect = (body: unknown) =>
    looplingAdapter.inspect(provider, handle, api(() => Response.json(body)).fetchImpl);

  it.each([
    ['oversized', () => Response.json({ ...queued, extra: 'x'.repeat(100_000) }), /64 KiB/],
    ['malformed', () => new Response('{'), /JSON/],
  ] as const)('does not retry %s status responses', async (_, response, message) => {
    const { calls, fetchImpl } = api(response);
    await expect(
      pollTask({
        check: (signal) => looplingAdapter.inspect(provider, handle, fetchImpl, signal),
        intervalMs: 0,
      }),
    ).rejects.toThrow(message);
    expect(calls).toHaveLength(1);
  });

  it('paces polls by the estimate and follows the deadline', async () => {
    const pollUntil = Date.parse('2026-12-23T08:31:00.000Z');
    expect(await inspect(queued)).toEqual({ phase: 'pending', pollAfterMs: 13_800, pollUntil });
    expect(await inspect({ ...queued, status: 'running', estimated_seconds: undefined })).toEqual({
      phase: 'running',
      pollAfterMs: 5000,
      pollUntil,
    });
  });

  it('keeps malformed estimates from causing immediate retries or timer overflow', async () => {
    expect(await inspect({ ...queued, estimated_seconds: 'unknown' })).toMatchObject({
      pollAfterMs: 5000,
    });
    expect(await inspect({ ...queued, estimated_seconds: 1e12 })).toMatchObject({
      pollAfterMs: 60_000,
    });
  });

  it('maps every final status', async () => {
    const url = 'https://media.example/clip.mp4?signature=one';
    expect(await inspect({ ...queued, status: 'succeeded', video: { url } })).toEqual({
      phase: 'succeeded',
      videoUrl: url,
    });
    const error = { code: 'provider_failed', message: "The provider didn't finish the render." };
    expect(await inspect({ ...queued, status: 'failed', ink_charged: 0, error })).toEqual({
      phase: 'failed',
      message: error.message,
    });
    expect(await inspect({ ...queued, status: 'cancelled' })).toMatchObject({ phase: 'cancelled' });
    await expect(inspect({ ...queued, status: 'succeeded', result_expired: true })).rejects.toThrow(
      /no download URL/,
    );
    await expect(inspect({ ...queued, status: 'other' })).rejects.toThrow(/unknown task status/);
  });

  it('reports a clip the account does not have', async () => {
    const { fetchImpl } = api(() =>
      refusal(404, 'not_found_error', 'generation_not_found', 'No generation with that id.'),
    );
    await expect(looplingAdapter.inspect(provider, handle, fetchImpl)).rejects.toThrow(
      RemoteTaskNotFoundError,
    );
  });
});

it.each([
  [200, true],
  [409, false],
])('cancel answers HTTP %i as cancelled: %s', async (status, cancelled) => {
  const { calls, fetchImpl } = api(() => Response.json({}, { status }));
  expect(await looplingAdapter.cancel?.(provider, handle, fetchImpl)).toEqual({ cancelled });
  expect(calls[0]?.url).toBe(`${API}/video/generations/${TASK_ID}/cancel`);
});
