import { describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  approval: undefined as string | undefined,
  serve: vi.fn(),
  resume: vi.fn(async () => {}),
  tools: [] as Array<{ execute: Function }>,
}));
vi.mock('@earendil-works/pi-roam/v1', () => ({
  defineFacet: (init: Function) => init({}, {}),
  agentTool: (_: unknown, name: string) => name,
  withTicks: () => ({ disabled: { value: [] } }),
  withAbortSignal: (abortSignal: AbortSignal) => ({ abortSignal }),
  BACKGROUND_CONTEXT: {},
}));
vi.mock('@earendil-works/pi-roam/v1/server', () => ({ serveRequestTypes: fixture.serve }));
vi.mock('@earendil-works/pi-roam/v1/harness', () => ({ switchesValue: vi.fn() }));
vi.mock('@earendil-works/pi-roam/v1/server/harness', () => ({ serveToolSwitches: vi.fn() }));
vi.mock('@earendil-works/pi-roam/v1/worker', () => ({
  normalizeMcpInputSchema: vi.fn(),
  withRequestInvocation: vi.fn(),
  raiseAsAgents: async () => {
    throw Error('approval offline');
  },
}));
vi.mock('@earendil-works/pi-roam/v1/worker/harness', () => ({
  againAll: vi.fn(),
  againWhen: vi.fn(),
  managedPart: vi.fn(),
  switchesTools: vi.fn(),
  thingHarness: (_: unknown, _tools: unknown, register: Function) => {
    fixture.tools = register([{ ref: { state: { value: { kind: 'live' } } } }]).tools;
  },
}));
vi.mock('./agent-error.ts', () => import('../packages/shared/src/agent-error.ts'));
vi.mock('./identity.ts', () => ({ id: 'fixture' }));
vi.mock('../packages/shared/roam/extension/plugin.ts', () => ({
  names: [],
  Tools: { name: 'fixture' },
  Grant: 'grant',
  get Approval() {
    return fixture.approval;
  },
  extension: { thingValue: vi.fn() },
}));
vi.mock('../packages/shared/roam/extension/hooks.ts', () => ({ createHooks: () => [] }));
vi.mock('../packages/shared/roam/extension/pool.ts', () => ({
  createPool: () => ({
    tools: () => new Map([['write', { name: 'write' }]]),
    current: async () => ({
      tools: [{ name: 'write' }],
      feature: {
        execute: async () => ({ token: 'pending', prompt: 'write?' }),
        resume: fixture.resume,
      },
    }),
  }),
}));
describe('Roam approval facets', () => {
  it('serves grants independently of ordinary approvals', async () => {
    await import('../packages/shared/roam/extension/server.ts');
    expect(fixture.serve).toHaveBeenCalledWith({}, ['grant']);
  });
  it('declines an outstanding confirmation when no request can be raised', async () => {
    fixture.approval = 'approval';
    await import('../packages/shared/roam/extension/worker.ts');
    const result = await fixture.tools[0].execute({}, { env: {}, callId: 'call' }, {});
    expect(result.isError).toBe(true);
    expect(result.structuredOutput.error.cause.message).toBe('approval offline');
    expect(fixture.resume).toHaveBeenCalledWith(
      'call',
      'pending',
      false,
      expect.anything(),
      'write',
      undefined,
    );
  });
});
