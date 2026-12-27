import { expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  start: vi.fn(),
  run: vi.fn(),
}));
vi.mock('@earendil-works/pi-roam/v1', () => ({
  method: vi.fn(),
  str: vi.fn(),
  uuidv7: () => crypto.randomUUID(),
  withAbortSignal: (_: unknown, ctx: unknown) => ctx,
}));
vi.mock('@earendil-works/pi-roam/v1/worker', () => ({
  chord: async (fn: Function, ctx: { abortSignal: AbortSignal }) =>
    Promise.race([
      fn({ get: () => runtime }),
      new Promise((_, reject) =>
        ctx.abortSignal.addEventListener('abort', () => reject(Error('cancelled'))),
      ),
    ]),
}));
vi.mock('@earendil-works/pi-roam/v1/worker/environments', () => ({ MachineProcesses: {} }));
vi.mock('./plugin.ts', () => ({ studio: { local: vi.fn() } }));
vi.mock('./program.ts', () => ({ bootstrap: '', program: '' }));

async function createRunner() {
  const { machineRunner } = await import('../packages/shared/roam/machine.ts');
  const run = machineRunner({
    serve: (_: unknown, create: Function) => {
      runtime.run = create({}, { registry: () => ({ value: runtime }) }).run;
    },
  } as never);
  return run;
}

it('returns actionable launcher failures before a media request is submitted', async () => {
  const run = await createRunner();
  const ctx = { abortSignal: new AbortController().signal } as never;
  runtime.start.mockRejectedValueOnce(
    Object.assign(Error('spawn node ENOENT'), { code: 'ENOENT' }),
  );
  await expect(run({} as never, {}, ctx, 30000)).resolves.toMatchObject({
    error: {
      code: 'media_start_failed',
      cause: { source: 'roam', code: 'ENOENT', message: 'spawn node ENOENT' },
    },
    errorCategory: 'media_start_failed',
    message: expect.stringMatching(
      /^\[media_start_failed\].*No request was sent.\nCause \(roam\): spawn node ENOENT/,
    ),
  });
});

it('lets the runner decide whether a failed image catalog is needed', async () => {
  const run = await createRunner();
  const ctx = { abortSignal: new AbortController().signal } as never;
  const typed = { list: vi.fn().mockRejectedValue(Error('catalog unavailable')) };
  const exited = Promise.withResolvers<number>();
  const write = vi.fn();
  runtime.start.mockImplementationOnce((_, { onStdout }) => {
    write
      .mockImplementationOnce(() => onStdout(Buffer.from('?')))
      .mockImplementationOnce(() => {
        onStdout(Buffer.from('{"data":{"message":"ok"}}'));
        exited.resolve(0);
      });
    return { write, close: vi.fn(), exited: exited.promise };
  });
  const result = await run({} as never, { prompt: 'sea' }, ctx, 30000, {
    operation: 'generate',
    models: {} as never,
    typed: typed as never,
  });
  expect(result).toEqual({ message: 'ok' });
  expect(JSON.parse(write.mock.calls[1]![0])).toMatchObject({
    error: { code: 'image_catalog_failed', cause: { message: 'catalog unavailable' } },
  });
});

it('runs local image routes without requesting a catalog', async () => {
  const run = await createRunner();
  const typed = { list: vi.fn() };
  runtime.start.mockImplementationOnce((_, { onStdout }) => ({
    write: () => onStdout(Buffer.from('{"data":{"message":"ok"}}')),
    close: vi.fn(),
    exited: Promise.resolve(0),
  }));
  const result = await run(
    {} as never,
    { prompt: 'sea' },
    { abortSignal: new AbortController().signal } as never,
    30000,
    { operation: 'generate', models: {} as never, typed: typed as never },
  );
  expect(result).toEqual({ message: 'ok' });
  expect(typed.list).not.toHaveBeenCalled();
});

it('signals a polling deadline to the runner before closing stdin', async () => {
  const run = await createRunner();
  const deadline = new AbortController();
  const writes: string[] = [];
  const exited = Promise.withResolvers<number>();
  const timeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(new AbortController().signal)
    .mockReturnValueOnce(deadline.signal);
  try {
    runtime.start.mockResolvedValueOnce({
      write(line: string) {
        writes.push(line);
        if (writes.length === 1) deadline.abort(new DOMException('Expired', 'TimeoutError'));
      },
      closeStdin: () => exited.resolve(0),
      close: vi.fn(),
      exited: exited.promise,
    });
    await run({} as never, {}, { abortSignal: new AbortController().signal } as never, 30000);
    expect(writes.slice(1)).toEqual(['timeout\n']);
  } finally {
    timeout.mockRestore();
  }
});

it('keeps cancelled media processes in the worker budget until they exit', async () => {
  const run = await createRunner();
  const exits = Promise.withResolvers<number>();
  const close = vi.fn();
  const request = (controller: AbortController) =>
    run({} as never, {}, { abortSignal: controller.signal } as never, 30000);
  try {
    for (let i = 0; i < 4; i++) {
      const controller = new AbortController();
      runtime.start.mockResolvedValueOnce({
        write: () => controller.abort(),
        close,
        closeStdin: vi.fn(),
        exited: exits.promise,
      });
      await expect(request(controller)).rejects.toThrow('cancelled');
    }
    await expect(request(new AbortController())).resolves.toMatchObject({
      error: { code: 'media_busy' },
    });
  } finally {
    exits.resolve(1);
  }
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(4));
  runtime.start.mockRejectedValueOnce(Error('started'));
  await expect(request(new AbortController())).resolves.toMatchObject({
    error: { code: 'media_start_failed', cause: { message: 'started' } },
  });
});

it.each([
  [1, ''],
  [0, 'Invalid output containing sensitive data'],
  [0, '{}'],
  [0, 'x'.repeat(65537)],
] as const)('reports an unknown outcome after media process exit %i', async (code, stdout) => {
  const run = await createRunner();
  runtime.start.mockImplementationOnce(async (_, { onStdout }) => ({
    write() {
      onStdout(Buffer.from(stdout));
    },
    close: vi.fn(),
    exited: Promise.resolve(code),
  }));
  const result = await run(
    {} as never,
    {},
    { abortSignal: new AbortController().signal } as never,
    30000,
  );
  expect(result.error.code).toBe('media_process_failed');
  expect(result.message).toContain('Check the job folder before retrying.');
  expect(result.message).not.toContain('sensitive data');
});

it('leads with the formatted failure and keeps the recovery data visible to the agent', async () => {
  const { mediaFailureReply } = await import('../packages/shared/roam/machine.ts');
  const value = {
    error: { code: 'failed', message: 'Download failed.' },
    message: '[failed] Download failed.',
    jobId: 'job-1',
    taskId: 'task-2',
  };
  const reply = mediaFailureReply(value);
  expect(reply.isError).toBe(true);
  expect(reply.structuredOutput).toEqual(value);
  expect(reply.output[0].text).toBe(
    '[failed] Download failed.\n{"jobId":"job-1","taskId":"task-2"}',
  );
});

it('aborts orphaned image work and holds its slot until the provider settles', async () => {
  const run = await createRunner();
  const pending = Promise.withResolvers<never>();
  const signals: AbortSignal[] = [];
  const models = {
    getModelsOfType: () => [],
    getModelOfType: () => ({}),
    generateImages: (_model: unknown, _input: unknown, { signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      return pending.promise;
    },
  };
  const request = () =>
    run(
      {} as never,
      { prompt: 'sea' },
      { abortSignal: new AbortController().signal } as never,
      30000,
      { operation: 'generate', models: models as never, typed: undefined },
    );
  const tasks = [];
  try {
    for (let i = 0; i < 4; i++) {
      runtime.start.mockImplementationOnce((_env, { onStdout }) => ({
        write: () => onStdout(Buffer.from('@{"context":{}}\n')),
        exited: Promise.resolve(1),
        close() {},
        closeStdin() {},
      }));
      tasks.push(request());
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(signals).toHaveLength(4);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(await request()).toMatchObject({ error: { code: 'media_busy' } });
  } finally {
    pending.reject(Error('stopped'));
    await Promise.all(tasks);
  }
});

it('never lets a list subprocess invoke image generation', async () => {
  const run = await createRunner();
  const models = {
    getModelsOfType: () => [],
    getModelOfType: () => ({}),
    generateImages: vi.fn(async () => ({ output: [] })),
  };
  runtime.start.mockImplementationOnce((_env, { onStdout }) => ({
    write: () => onStdout(Buffer.from('@{"context":{}}\n')),
    exited: Promise.resolve(1),
    close() {},
    closeStdin() {},
  }));
  await run(
    {} as never,
    { command: 'list' },
    { abortSignal: new AbortController().signal } as never,
    30000,
    { operation: 'list', models: models as never, typed: undefined },
  );
  expect(models.generateImages).not.toHaveBeenCalled();
});
