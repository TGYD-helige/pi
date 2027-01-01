import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMem0Provider, deleteMemory } from '../provider.js';
import { createMem0MemoryTool } from '../tools.js';

const sdk = vi.hoisted(() => ({
  constructed: vi.fn(),
  update: vi.fn(),
  history: vi.fn(),
  warmup: vi.fn(),
  search: vi.fn().mockResolvedValue([]),
  add: vi.fn().mockResolvedValue({ results: [] }),
  getAll: vi.fn().mockResolvedValue([]),
  get: vi.fn(),
  delete: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('mem0ai', () => ({
  MemoryClient: class {
    _fetchWithErrorHandling = vi.fn();
    get = sdk.get;
    delete = sdk.delete;
  },
}));
vi.mock('mem0ai/oss', () => ({
  Memory: class {
    constructor() {
      sdk.constructed();
    }
    update = sdk.update;
    history = sdk.history;
    search = sdk.search;
    get = sdk.get;
    add = sdk.add;
    delete = sdk.delete;
    getAll(options: { filters: { user_id: string } }) {
      return options.filters.user_id === '__warmup__' ? sdk.warmup() : sdk.getAll(options);
    }
  },
}));

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const options = { config: { mode: 'embedded' as const, oss: { disableHistory: true } } };

describe('scoped Mem0 deletion', () => {
  const scope = { userId: 'user', agentId: 'agent' };
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['GET', 'DELETE'])('reports what ran when %s returns invalid JSON', async (method) => {
    const provider = await createMem0Provider({
      config: { mode: 'self-hosted', baseUrl: 'http://localhost' },
    });
    const request = vi.fn(async (_url: string, init: RequestInit) =>
      init.method === method
        ? new Response('{')
        : Response.json({ id: 'key', user_id: 'user', agent_id: 'agent' }),
    );
    vi.stubGlobal('fetch', request);
    await expect(deleteMemory(provider, 'key', undefined, scope)).rejects.toThrow(
      method === 'GET' ? /did not start/ : /outcome is unknown/,
    );
    expect(request).toHaveBeenCalledTimes(method === 'GET' ? 1 : 2);
  });

  it('retains only unconfirmed Platform deletes when releasing the guard', async () => {
    const provider = await createMem0Provider({ config: { mode: 'platform', apiKey: 'fixture' } });
    const release = vi.fn();
    provider.claimDeletion = () => release;
    sdk.get.mockResolvedValue({ id: 'key', userId: 'user' });
    sdk.delete.mockRejectedValueOnce(
      Object.assign(new Error('Forbidden'), { errorCode: 'HTTP_403' }),
    );
    await expect(deleteMemory(provider, 'key', undefined, scope)).rejects.toThrow(/refused/);
    expect(release).toHaveBeenLastCalledWith(undefined);

    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    sdk.delete.mockImplementationOnce(async () => controller.abort(reason));
    await expect(deleteMemory(provider, 'key', controller.signal, scope)).rejects.toBe(reason);
    expect(release).toHaveBeenLastCalledWith(['key']);
  });

  it.each([
    ['platform', { id: 'key', userId: 'user' }, true],
    ['platform', { id: 'key', agentId: 'agent' }, true],
    ['platform', { id: 'key', userId: 'other' }, false],
    ['embedded', { id: 'key', user_id: 'user', agent_id: 'agent' }, true],
    ['embedded', { id: 'key', user_id: 'user', agent_id: 'other' }, false],
    ['embedded', { id: 'other', user_id: 'user', agent_id: 'agent' }, false],
    ['embedded', { id: 'key', metadata: { user_id: 'user', agent_id: 'agent' } }, false],
  ] as const)('checks %s ownership on the requested ID (%j)', async (mode, record, allowed) => {
    vi.clearAllMocks();
    sdk.get.mockResolvedValueOnce(record);
    const provider = await createMem0Provider(
      mode === 'platform' ? { config: { mode, apiKey: 'fixture' } } : options,
    );
    const result = deleteMemory(provider, 'key', undefined, scope);
    if (allowed) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toThrow('configured memory scope');
    expect(sdk.get).toHaveBeenCalledWith('key');
    expect(sdk.getAll).not.toHaveBeenCalled();
    expect(sdk.delete).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });
});

describe('embedded Mem0 readiness', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    'get',
    'delete',
  ] as const)('holds the deletion guard only for a dispatched delete during %s', async (operation) => {
    const controller = new AbortController();
    const pending = deferred();
    const release = vi.fn();
    sdk.warmup.mockResolvedValueOnce([]);
    if (operation === 'delete') sdk.get.mockResolvedValueOnce({ id: 'key', user_id: 'user' });
    sdk[operation].mockReturnValueOnce(
      pending.promise.then(() => ({ id: 'key', user_id: 'user' })),
    );
    const provider = await createMem0Provider(options);
    provider.claimDeletion = () => release;
    const done = deleteMemory(provider, 'key', controller.signal, { userId: 'user' }).catch(
      (e) => e,
    );
    try {
      await vi.waitFor(() => expect(sdk[operation]).toHaveBeenCalledWith('key'));
      controller.abort();
      await new Promise((resolve) => setImmediate(resolve));
      expect(release).toHaveBeenCalledTimes(operation === 'get' ? 1 : 0);
      if (operation === 'get') {
        await expect(provider.hasScopedMemory?.('key', { userId: 'user' })).rejects.toThrow(
          'still running',
        );
        expect(sdk.get).toHaveBeenCalledOnce();
      }
    } finally {
      pending.resolve();
      await done;
    }
    expect(await done).toBe(controller.signal.reason);
    expect(release).toHaveBeenCalledOnce();
    expect(sdk.delete).toHaveBeenCalledTimes(operation === 'delete' ? 1 : 0);
  });

  it.each([
    'get',
    'getAll',
    'history',
  ] as const)('keeps cancelled embedded %s single-flight until settlement', async (operation) => {
    const pending = deferred();
    const provider = await createMem0Provider(options);
    await provider.ready;
    const record = { id: 'key', user_id: 'user', memory: 'current' };
    const value = operation === 'get' ? record : [];
    const controller = new AbortController();
    const call = (signal?: AbortSignal) => {
      const scope = { userId: 'user', ...(signal ? { signal } : {}) };
      if (operation === 'get') return provider.getScoped!('key', scope);
      if (operation === 'getAll') return provider.scan!(scope);
      return provider.history!('key', signal);
    };
    sdk[operation].mockReturnValueOnce(pending.promise.then(() => value)).mockResolvedValue(value);
    const first = call(controller.signal);
    try {
      await vi.waitFor(() => expect(sdk[operation]).toHaveBeenCalledOnce());
      controller.abort();
      await expect(first).rejects.toBe(controller.signal.reason);
      await expect(call()).rejects.toThrow('still running');
      expect(sdk[operation]).toHaveBeenCalledOnce();
    } finally {
      pending.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await call();
    expect(sdk[operation]).toHaveBeenCalledTimes(2);
  });

  it('locks before update verification and holds the cleanup lock until a cancelled SDK edit settles', async () => {
    const pending = deferred();
    const provider = await createMem0Provider(options);
    const controller = new AbortController();
    const release = vi.fn();
    const claim = vi.fn(() => release);
    provider.claimDeletion = claim;
    sdk.get.mockResolvedValueOnce({ id: 'key', user_id: 'user', memory: 'current' });
    sdk.update.mockReturnValueOnce(pending.promise);
    const tool = createMem0MemoryTool({
      getProvider: () => provider,
      getUserId: () => 'user',
      getAgentId: () => undefined,
      isEnabled: () => true,
    });
    const result = tool.execute(
      'call',
      { action: 'update', memory_id: 'key', content: 'new' },
      controller.signal,
      undefined,
      {} as never,
    );
    try {
      await vi.waitFor(() => expect(sdk.update).toHaveBeenCalledOnce());
      controller.abort();
      await expect(result).rejects.toThrow();
      expect(claim).toHaveBeenCalledWith([], ['key']);
      expect(claim).toHaveBeenCalledBefore(sdk.get);
      expect(release).not.toHaveBeenCalled();
    } finally {
      pending.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(release).toHaveBeenCalledOnce();
  });

  it('returns during warmup and gates every concurrent operation on one initialization', async () => {
    const warmup = deferred();
    sdk.warmup.mockReturnValue(warmup.promise);
    let provider: Awaited<ReturnType<typeof createMem0Provider>> | undefined;
    const factory = createMem0Provider(options).then((value) => {
      provider = value;
    });
    try {
      await vi.waitFor(() => expect(provider).toBeDefined());
      await vi.waitFor(() => expect(sdk.warmup).toHaveBeenCalledOnce());
      const operations = [
        provider!.search('query', { userId: 'u' }),
        provider!.getAll({ userId: 'u' }),
        provider!.getDedupGroups!({ userId: 'u' }),
        provider!.delete('id'),
        provider!.add([{ role: 'user', content: 'memory' }], { userId: 'u' }),
      ];
      await new Promise((resolve) => setImmediate(resolve));
      for (const operation of [sdk.search, sdk.getAll, sdk.delete, sdk.add])
        expect(operation).not.toHaveBeenCalled();
      warmup.resolve();
      await Promise.all(operations);
      expect(sdk.constructed).toHaveBeenCalledOnce();
      expect(sdk.warmup).toHaveBeenCalledOnce();
      expect(sdk.search).toHaveBeenCalledOnce();
      expect(sdk.getAll).toHaveBeenCalledTimes(2);
      expect(sdk.delete).toHaveBeenCalledOnce();
      expect(sdk.add).toHaveBeenCalledOnce();
    } finally {
      warmup.resolve();
      await factory;
    }
  });

  it.each([
    'construction',
    'warmup',
  ])('keeps %s failures observable by later operations', async (phase) => {
    const failure = new Error('SDK initialization failed');
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
    if (phase === 'construction')
      sdk.constructed.mockImplementationOnce(() => {
        throw failure;
      });
    const warmup = deferred();
    sdk.warmup.mockReturnValue(warmup.promise);
    const provider = await createMem0Provider(options);
    if (phase === 'warmup') {
      await vi.waitFor(() => expect(sdk.warmup).toHaveBeenCalledOnce());
      warmup.reject(failure);
    }
    await vi.waitFor(() =>
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
        '[pi-memory-mem0] embedded initialization failed',
      ),
    );
    await expect(provider.search('query', { userId: 'u' })).rejects.toBe(failure);
    await expect(provider.getAll({ userId: 'u' })).rejects.toBe(failure);
    expect(sdk.constructed).toHaveBeenCalledOnce();
    expect(sdk.search).not.toHaveBeenCalled();
    expect(sdk.getAll).not.toHaveBeenCalled();
  });

  it('retries a failed warmup once for concurrent callers after cooldown', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10000);
    sdk.warmup.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([]);
    const provider = await createMem0Provider(options);
    await expect(provider.ready).rejects.toThrow('offline');
    await expect(provider.search('first', { userId: 'u' })).rejects.toThrow('offline');
    clock.mockReturnValue(11000);
    await Promise.all([
      provider.search('second', { userId: 'u' }),
      provider.getAll({ userId: 'u' }),
    ]);
    expect(sdk.warmup).toHaveBeenCalledTimes(2);
    expect(sdk.constructed).toHaveBeenCalledOnce();
    expect(sdk.search).toHaveBeenCalledOnce();
  });

  it('cancels only one waiter while initialization continues for other operations', async () => {
    const warmup = deferred();
    sdk.warmup.mockReturnValue(warmup.promise);
    const provider = await createMem0Provider(options);
    const controller = new AbortController();
    const cancelled = provider.search('cancelled', { userId: 'u', signal: controller.signal });
    const surviving = provider.search('surviving', { userId: 'u' });
    try {
      await vi.waitFor(() => expect(sdk.warmup).toHaveBeenCalledOnce());
      controller.abort(new Error('caller cancelled'));
      await expect(cancelled).rejects.toThrow('caller cancelled');
      expect(sdk.search).not.toHaveBeenCalled();
      warmup.resolve();
      await expect(surviving).resolves.toEqual([]);
      expect(sdk.search).toHaveBeenCalledExactlyOnceWith('surviving', {
        filters: { user_id: 'u' },
      });
      expect(sdk.constructed).toHaveBeenCalledOnce();
    } finally {
      warmup.resolve();
      await Promise.allSettled([cancelled, surviving]);
    }
  });
});
