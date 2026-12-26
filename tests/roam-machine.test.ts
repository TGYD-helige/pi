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

it('keeps cancelled media processes in the worker budget until they exit', async () => {
  const { machineRunner } = await import('../packages/shared/roam/machine.ts');
  const run = machineRunner({
    serve: (_: unknown, create: Function) => {
      runtime.run = create({}, { registry: () => ({ value: runtime }) }).run;
    },
  } as never);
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
    await expect(request(new AbortController())).rejects.toThrow('media_busy');
  } finally {
    exits.resolve(1);
  }
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(4));
  runtime.start.mockRejectedValueOnce(Error('started'));
  await expect(request(new AbortController())).rejects.toThrow('started');
});
