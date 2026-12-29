import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveProvider } from '../config.js';
import { CancelledError } from '../errors.js';
import { collectTask } from '../jobs/remote-task.js';
import { adapter as ark } from '../providers/ark.js';
import { adapter as newapi } from '../providers/newapi.js';
import type { VideoProviderAdapter } from '../types.js';

describe('paid task status deadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function collect(style: 'newapi' | 'ark', adapter: VideoProviderAdapter, signal?: AbortSignal) {
    return collectTask({
      adapter,
      provider: resolveProvider(
        { providers: { [style]: { apiKey: 'fixture', baseUrl: 'https://fixture.example' } } },
        style,
      ),
      handle: { taskId: 'paid', requestFingerprint: 'fp', submittedAt: 'now' },
      videoPath: 'clip.mp4',
      signal,
      onDownload: vi.fn(),
    });
  }

  it('collects a slow NewAPI result after 45 seconds without resubmitting', async () => {
    const submit = vi.fn();
    const downloadTo = vi.fn().mockResolvedValue({ path: 'clip.mp4', bytes: 42 });
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
          setTimeout(
            () =>
              resolve(
                Response.json({ status: 'succeeded', url: 'https://fixture.example/clip.mp4' }),
              ),
            45000,
          );
        }),
    );
    const result = collect('newapi', { ...newapi, submit, downloadTo });

    await vi.advanceTimersByTimeAsync(45000);
    await expect(result).resolves.toEqual({ path: 'clip.mp4', bytes: 42 });
    expect(submit).not.toHaveBeenCalled();
    expect(downloadTo).toHaveBeenCalledOnce();
  });

  function interruptedBody(init: RequestInit, reset = false) {
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"status":'));
          if (reset) return controller.error(new TypeError('terminated'));
          init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason), {
            once: true,
          });
        },
      }),
    );
  }

  it.each(['timeout', 'reset'])('retries the same task after a status body %s', async (failure) => {
    const fetch = vi
      .fn()
      .mockImplementationOnce((_url, init) => interruptedBody(init, failure === 'reset'))
      .mockResolvedValueOnce(
        Response.json({ status: 'succeeded', url: 'https://fixture.example/clip.mp4' }),
      );
    vi.stubGlobal('fetch', fetch);
    const downloadTo = vi.fn().mockResolvedValue({ path: 'clip.mp4', bytes: 42 });
    const result = expect(collect('newapi', { ...newapi, downloadTo })).resolves.toMatchObject({
      bytes: 42,
    });
    await vi.advanceTimersByTimeAsync(122_000);
    await result;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]![0]).toBe(fetch.mock.calls[0]![0]);
    expect(downloadTo).toHaveBeenCalledOnce();
  });

  it('does not retry when cancelled during a status body read', async () => {
    const fetch = vi.fn((_url, init) => interruptedBody(init));
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    const result = expect(collect('ark', ark, controller.signal)).rejects.toBeInstanceOf(
      CancelledError,
    );
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    await result;
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['ark', 30000],
    ['newapi', 120000],
  ] as const)('bounds each %s check', async (style, limit) => {
    const adapter = style === 'newapi' ? newapi : ark;
    const request = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
        }),
    );
    vi.stubGlobal('fetch', request);
    const controller = new AbortController();
    const done = expect(collect(style, adapter, controller.signal)).rejects.toThrow();
    const first = request.mock.calls[0]![1].signal!;
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(first.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.reason.name).toBe('TimeoutError');

    await vi.advanceTimersToNextTimerAsync();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]![0]).toBe(request.mock.calls[0]![0]);
    controller.abort();
    await done;
    expect(request.mock.calls[1]![1].signal!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
