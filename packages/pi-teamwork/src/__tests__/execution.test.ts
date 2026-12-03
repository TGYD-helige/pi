import { afterEach, describe, expect, it, vi } from 'vitest';
import piTeamworkExtension from '../index.js';

vi.mock('@amaster.ai/pi-shared/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@amaster.ai/pi-shared/settings')>()),
  loadPiSettings: () => ({ provider: 'multica', multica: { token: 'test-only' } }),
}));
type Tool = {
  name: string;
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ isError?: boolean }>;
};
function setup(exec: ReturnType<typeof vi.fn>) {
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const tools = new Map<string, Tool>();
  piTeamworkExtension({
    on: (name: string, handler: (...args: unknown[]) => Promise<unknown>) =>
      handlers.set(name, handler),
    registerMcpServer: vi.fn(),
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    registerCommand: vi.fn(),
    exec,
  } as never);
  const start = () =>
    handlers.get('session_start')!(
      {},
      { cwd: '/repo', ui: { setStatus: vi.fn(), notify: vi.fn() } },
    );
  return { tools, handlers, start };
}
describe('piTeamworkExtension execution', () => {
  it('keeps a provider timeout distinct from configuration failures and preserves upstream cause', async () => {
    const exec = vi.fn(async (_command, args) => {
      if (args[0] === 'issue') throw new DOMException('multica rpc timeout', 'TimeoutError');
      return { stdout: '{}', stderr: '', code: 0 };
    });
    const { tools, handlers, start } = setup(exec);
    await start();
    await new Promise((resolve) => setImmediate(resolve));
    const result = await tools.get('issue_get')!.execute('call', { id: 'one' });
    expect(result).toHaveProperty('structuredContent.errorCategory', 'timeout');
    expect(result).toHaveProperty('structuredContent.error.cause.message', 'multica rpc timeout');
    await handlers.get('session_shutdown')!({}, {});
  });

  it('preserves Multica CLI stderr in Cause on non-zero exit', async () => {
    const exec = vi.fn(async (_command, args) => {
      if (args[0] === 'issue') return { stdout: '', stderr: 'issue not found: one', code: 1 };
      return { stdout: '{}', stderr: '', code: 0 };
    });
    const { tools, handlers, start } = setup(exec);
    await start();
    await new Promise((resolve) => setImmediate(resolve));
    const result = await tools.get('issue_get')!.execute('call', { id: 'one' });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'multica_command_failed',
          cause: {
            source: 'Multica CLI',
            message: 'Exited with status 1: issue not found: one',
          },
        },
      },
    });
    await handlers.get('session_shutdown')!({}, {});
  });

  it('falls back to stdout when Multica CLI stderr is whitespace-only', async () => {
    const exec = vi.fn(async (_command, args) => {
      if (args[0] === 'issue') return { stdout: 'error from stdout', stderr: '   \n', code: 1 };
      return { stdout: '{}', stderr: '', code: 0 };
    });
    const { tools, handlers, start } = setup(exec);
    await start();
    await new Promise((resolve) => setImmediate(resolve));
    const result = await tools.get('issue_get')!.execute('call', { id: 'one' });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: 'multica_command_failed',
          cause: {
            source: 'Multica CLI',
            message: 'Exited with status 1: error from stdout',
          },
        },
      },
    });
    await handlers.get('session_shutdown')!({}, {});
  });

  afterEach(() => vi.restoreAllMocks());
  it('stops the issue write sequence on caller cancellation without cancelling other calls', async () => {
    const controller = new AbortController();
    const cancellation = new DOMException('Cancelled', 'AbortError');
    const exec = vi.fn(
      async (_command: string, args: string[], options: { signal: AbortSignal }) => {
        if (args[0] === 'issue' && args[1] === 'status') {
          expect(options.signal.aborted).toBe(false);
          controller.abort(cancellation);
        }
        return { stdout: '{"id":"other","title":"Other","status":"todo"}', stderr: '', code: 0 };
      },
    );
    const { tools, handlers, start } = setup(exec);
    await start();
    await new Promise((resolve) => setImmediate(resolve));
    await expect(
      tools
        .get('issue_update')!
        .execute('call', { id: 'one', status: 'done', title: 'New' }, controller.signal),
    ).rejects.toMatchObject({
      name: 'AbortError',
      message: '[cancelled] The tool call was cancelled.',
    });
    expect(
      exec.mock.calls.filter(([, args]) => args[0] === 'issue').map(([, args]) => args[1]),
    ).toEqual(['status']);
    expect((await tools.get('issue_get')!.execute('other-call', { id: 'other' })).isError).not.toBe(
      true,
    );
    await handlers.get('session_shutdown')!({}, {});
  });

  it('gives all commands in one update the remaining absolute budget', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const budgets: number[] = [];
    const exec = vi.fn(async (_command: string, args: string[], options: { timeout: number }) => {
      if (args[0] === 'issue') {
        budgets.push(options.timeout);
        now += 1000;
      }
      return { stdout: '{"id":"one","title":"New","status":"done"}', stderr: '', code: 0 };
    });
    const { tools, handlers, start } = setup(exec);
    await start();
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      (
        await tools
          .get('issue_update')!
          .execute('call', { id: 'one', status: 'done', title: 'New' })
      ).isError,
    ).not.toBe(true);
    expect(budgets).toEqual([30_000, 29_000, 28_000]);
    await handlers.get('session_shutdown')!({}, {});
  });

  it('cancels a tool waiting for initialization without starting an issue command', async () => {
    const exec = vi.fn(() => new Promise(() => {}));
    const { tools, handlers, start } = setup(exec);
    await start();
    const controller = new AbortController();
    const pending = tools
      .get('issue_update')!
      .execute('call', { id: 'one', title: 'New' }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      message: '[cancelled] The tool call was cancelled.',
    });
    expect(exec).toHaveBeenCalledTimes(1);
    await handlers.get('session_shutdown')!({}, {});
  });
});
