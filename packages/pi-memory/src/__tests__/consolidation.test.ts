import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Context } from '@earendil-works/pi-ai';
import {
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  registerFauxProvider,
  streamSimple,
} from '@earendil-works/pi-ai/compat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildConsolidationUserPrompt,
  CONSOLIDATION_SYSTEM_PROMPT,
  type DreamTurn,
  runConsolidation,
} from '../consolidation.js';

describe('consolidation', () => {
  describe('runConsolidation', () => {
    let memoryDir: string;

    beforeEach(async () => {
      memoryDir = await mkdtemp(path.join(tmpdir(), 'pi-memory-consolidation-'));
    });

    afterEach(async () => {
      await rm(memoryDir, { recursive: true, force: true });
    });

    it.each([
      'present',
      'missing',
      'oversized',
      'oversized with BOM',
    ])('handles guidance file (%s) as system policy', async (state) => {
      const guidanceFile = path.join(memoryDir, 'policy.md');
      const policy = 'Keep only cross-project preferences.';
      const limit = 128 * 1024;
      if (state === 'present') await writeFile(guidanceFile, policy.padStart(limit));
      if (state === 'oversized') await writeFile(guidanceFile, 'x'.repeat(limit + 1));
      if (state === 'oversized with BOM')
        await writeFile(guidanceFile, '\uFEFF' + 'x'.repeat(limit - 2));
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const provider = registerFauxProvider({ provider: 'pi-memory-policy' });
      const model = provider.getModel();
      let prompt: string | undefined;
      provider.setResponses([
        (context) => {
          prompt = getCurrentSystemPrompt(context.messages);
          expect(JSON.stringify(context.messages.filter((m) => m.role === 'user'))).not.toContain(
            policy,
          );
          return fauxAssistantMessage('Nothing to save.');
        },
      ]);
      try {
        expect(
          await runConsolidation({
            memoryDir,
            guidanceFile,
            turns: [],
            modelConfig: { provider: model.provider, model: model.id },
            modelRegistry: {
              find: () => model,
              getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
            },
          }),
        ).toBe(true);
        if (state === 'present') {
          expect(prompt).toContain(CONSOLIDATION_SYSTEM_PROMPT);
          expect(prompt).toContain(policy);
        } else {
          expect(prompt).toBe(CONSOLIDATION_SYSTEM_PROMPT);
          expect(log).toHaveBeenCalledWith(expect.stringContaining('guidanceFile'));
        }
      } finally {
        provider.unregister();
        log.mockRestore();
      }
    });

    it.each([
      ['TimeoutError', 'request timed out: test-token', 'timeout'],
      ['AbortError', 'The operation was aborted: test-token', 'cancelled'],
      ['AbortError', 'This operation was aborted', 'cancelled'],
      ['NetworkError', 'fetch failed', 'network_error'],
    ])('retains %s after the real Agent converts the error', async (name, message, category) => {
      const provider = registerFauxProvider({ provider: 'pi-memory-consolidation-errors' });
      const model = provider.getModel();
      if (name === 'NetworkError')
        vi.stubGlobal(
          'fetch',
          vi.fn().mockRejectedValue(
            new TypeError('fetch failed', {
              cause: Object.assign(new Error('test-token'), { code: 'ECONNRESET' }),
            }),
          ),
        );
      provider.setResponses([
        async (_context, options) => {
          if (name === 'NetworkError')
            await (options?.fetch ?? globalThis.fetch)('https://example.com');
          throw new DOMException(message, name);
        },
      ]);
      try {
        await expect(
          runConsolidation({
            memoryDir,
            turns: [],
            modelConfig: { provider: model.provider, model: model.id },
            modelRegistry: {
              find: () => model,
              getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
            },
          }),
        ).rejects.toMatchObject({ errorCategory: category });
      } finally {
        vi.unstubAllGlobals();
        provider.unregister();
      }
    });

    it('cancels an in-flight Agent before a delayed response can write memory', async () => {
      const provider = registerFauxProvider({ provider: 'pi-memory-cancel-consolidation' });
      const model = provider.getModel();
      const controller = new AbortController();
      let release!: () => void;
      let entered!: () => void;
      let providerSignal: AbortSignal | undefined;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      provider.setResponses([
        async (_context, options) => {
          providerSignal = options?.signal;
          entered();
          await blocked;
          return fauxAssistantMessage(
            fauxToolCall('memory_add', { target: 'memory', content: 'late mutation' }),
            { stopReason: 'toolUse' },
          );
        },
        () => fauxAssistantMessage('Saved.'),
      ]);
      try {
        const pending = runConsolidation({
          memoryDir,
          turns: [],
          signal: controller.signal,
          modelConfig: { provider: model.provider, model: model.id },
          modelRegistry: {
            find: () => model,
            getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
          },
        });
        await started;
        controller.abort();
        const cancelled = providerSignal?.aborted;
        release();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        await expect(readFile(path.join(memoryDir, 'MEMORY.md'), 'utf8')).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect(cancelled).toBe(true);
      } finally {
        release();
        provider.unregister();
      }
    });

    it('rejects a failed memory tool even when the model finishes normally', async () => {
      const provider = registerFauxProvider({ provider: 'pi-memory-failed-consolidation' });
      const model = provider.getModel();
      provider.setResponses([
        () =>
          fauxAssistantMessage(
            fauxToolCall('memory_remove', { target: 'memory', oldText: 'missing entry' }),
            { stopReason: 'toolUse' },
          ),
        () => fauxAssistantMessage('Finished.'),
      ]);
      try {
        await expect(
          runConsolidation({
            memoryDir,
            turns: [],
            modelConfig: { provider: model.provider, model: model.id },
            modelRegistry: {
              find: () => model,
              getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
            },
          }),
        ).rejects.toThrow(/memory tool failed/);
      } finally {
        provider.unregister();
      }
    });

    it.each([
      'unset',
      'allow',
      'deny',
      'ask',
      'revoked',
      'scheduled',
      'scheduled unanswered',
      'scheduled already consolidated',
      'scheduled extraction',
    ])('controls Roam background memory writes with %s authorization', async (decision) => {
      const { registerFeature } = await import('../roam.js');
      const provider = registerFauxProvider({ provider: 'pi-memory-authorization' });
      const model = provider.getModel();
      const scheduled = decision.startsWith('scheduled');
      const previous = decision === 'scheduled already consolidated';
      const allowed = decision === 'allow' || previous;
      const config = (enabled: boolean | undefined) =>
        JSON.stringify({
          'pi-memory': {
            dataDir: memoryDir,
            dreaming: { enabled, minTurnsSinceLastRun: 1, minHoursSinceLastRun: 0 },
            ...(decision === 'scheduled extraction' && {
              extractionModel: { provider: model.provider, model: model.id },
              extractionInterval: 2,
            }),
          },
          'pi-security': {
            profile: 'fixture',
            security: {
              profiles: {
                fixture: {
                  extends: 'default',
                  rules: [
                    {
                      id: 'write',
                      ...(scheduled && {
                        triggers: ['cron'],
                        senderTrusts: ['service'],
                      }),
                      priority: 999,
                      tools: ['memory_add'],
                      decision: {
                        kind: scheduled
                          ? 'deny'
                          : decision === 'revoked' || decision === 'unset'
                            ? 'allow'
                            : decision,
                        reason: 'test rule',
                      },
                    },
                  ],
                },
              },
            },
          },
        });
      const settings = path.join(memoryDir, 'settings.json');
      vi.stubEnv('PI_AGENT_HOME', memoryDir);
      vi.stubEnv('PI_CODING_AGENT_DIR', memoryDir);
      const handlers = new Map();
      let history:
        | ((messages: unknown[], model: unknown, sources: unknown) => Promise<void>)
        | undefined;
      registerFeature({
        listen: handlers.set.bind(handlers),
        sessionId: 'room',
        onHistory: (fn: typeof history) => {
          history = fn;
        },
        command: vi.fn(),
        tool: vi.fn(),
        appendEntry: vi.fn(),
      } as never);
      const ctx = {
        cwd: memoryDir,
        model,
        modelRegistry: {
          find: () => model,
          getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
        },
        sessionManager: { getSessionId: () => 'room', getEntries: () => [], getBranch: () => [] },
        ui: { setStatus: vi.fn(), notify: vi.fn() },
      };
      const results: unknown[] = [];
      provider.setResponses([
        () =>
          fauxAssistantMessage(
            fauxToolCall('memory_add', { target: 'memory', content: 'Project uses Node 24.' }),
            { stopReason: 'toolUse' },
          ),
        (context) => {
          results.push(context.messages.at(-1));
          return fauxAssistantMessage('Done.');
        },
      ]);
      try {
        await writeFile(settings, config(decision === 'unset' ? undefined : true));
        await handlers.get('session_start')({}, ctx);
        if (decision === 'unset') {
          expect(history).toBeUndefined();
          return;
        }
        if (decision === 'revoked') await writeFile(settings, config(false));
        if (decision === 'scheduled extraction') {
          const turn = handlers.get('turn_end');
          await turn(
            { message: { role: 'assistant', content: 'Remember Node 24.' }, toolResults: [] },
            ctx,
          );
          await turn(
            {
              message: { role: 'assistant', content: [{ type: 'toolCall' }] },
              toolResults: [{ toolName: 'scheduler_list', isError: false }],
            },
            { ...ctx, inputPlugins: ['pi-task-scheduler'] },
          );
          await vi.waitFor(() => expect(results).toHaveLength(1));
        } else {
          if (previous) {
            const { writeDreamingState } = await import('../dreaming-state.js');
            await writeDreamingState(
              { lastConsolidatedAt: new Date(2).toISOString(), lastSessionCount: 1 },
              path.join(memoryDir, 'roam', 'pi-memory', 'room'),
            );
          }
          await history!(
            [
              ...(previous
                ? [
                    { role: 'user', content: 'Scheduled check.', timestamp: 1 },
                    { role: 'assistant', content: 'Done.', timestamp: 2 },
                  ]
                : []),
              { role: 'user', content: 'Remember Node 24.', timestamp: previous ? 3 : 1 },
              ...(decision === 'scheduled unanswered'
                ? [{ role: 'user', content: 'Please continue.', timestamp: 2 }]
                : []),
              { role: 'assistant', content: 'Okay.', timestamp: 4 },
            ],
            model,
            { plugins: [], history: scheduled ? [[1, 'pi-task-scheduler']] : [] },
          );
        }
        expect(results).toMatchObject([
          { role: 'toolResult', toolName: 'memory_add', isError: !allowed },
        ]);
        const saved = await readFile(path.join(memoryDir, 'MEMORY.md'), 'utf8').catch((error) => {
          if (error.code === 'ENOENT') return '';
          throw error;
        });
        expect(saved.includes('Project uses Node 24.')).toBe(allowed);
      } finally {
        await handlers.get('session_shutdown')?.({}, ctx);
        provider.unregister();
        vi.unstubAllEnvs();
      }
    });

    it('executes memory tools and preserves their results through the real Agent loop', async () => {
      const provider = registerFauxProvider({ provider: 'pi-memory-test' });
      const model = provider.getModel();
      provider.setResponses([
        (context, options) => {
          expect(getCurrentSystemPrompt(context.messages)).toBe(CONSOLIDATION_SYSTEM_PROMPT);
          expect(getCurrentTools(context.messages).map((tool) => tool.name)).toContain(
            'memory_add',
          );
          expect(options).toMatchObject({ apiKey: 'test-key' });
          return fauxAssistantMessage(
            fauxToolCall('memory_add', { target: 'memory', content: 'The project uses Node 24.' }),
            { stopReason: 'toolUse' },
          );
        },
        (context) => {
          expect(context.messages.at(-1)).toMatchObject({
            role: 'toolResult',
            toolName: 'memory_add',
            isError: false,
          });
          return fauxAssistantMessage('Saved.');
        },
      ]);
      try {
        expect(
          await runConsolidation({
            memoryDir,
            turns: [],
            modelConfig: { provider: model.provider, model: model.id },
            modelRegistry: {
              find: () => model,
              getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
            },
          }),
        ).toBe(true);
        expect(await readFile(path.join(memoryDir, 'MEMORY.md'), 'utf8')).toContain(
          'The project uses Node 24.',
        );
        expect(provider.state.callCount).toBe(2);
      } finally {
        provider.unregister();
      }
    });

    it('streams through the registry for providers registered by extensions', async () => {
      const provider = registerFauxProvider({ provider: 'pi-memory-extension-provider' });
      const backing = provider.getModel();
      // compat streaming has no provider for this api; only the registry can serve it.
      const model = { ...backing, api: 'pi-memory-extension-only-api' };
      provider.setResponses([() => fauxAssistantMessage('Nothing to change.')]);
      // Like Pi's ModelRegistry, the stream is a method that needs its receiver.
      const modelRegistry = {
        backing,
        find: () => model,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
        streamSimple(this: { backing: typeof backing }, _m: unknown, c: Context, o?: object) {
          return streamSimple(this.backing, c, o);
        },
      };
      try {
        await expect(
          runConsolidation({
            memoryDir,
            turns: [],
            modelConfig: { provider: model.provider, model: model.id },
            modelRegistry: modelRegistry as never,
          }),
        ).resolves.toBe(true);
        expect(provider.state.callCount).toBe(1);
      } finally {
        provider.unregister();
      }
    });
  });

  describe('CONSOLIDATION_SYSTEM_PROMPT', () => {
    it('contains all four phases', () => {
      expect(CONSOLIDATION_SYSTEM_PROMPT).toContain('Phase 1');
      expect(CONSOLIDATION_SYSTEM_PROMPT).toContain('Phase 2');
      expect(CONSOLIDATION_SYSTEM_PROMPT).toContain('Phase 3');
      expect(CONSOLIDATION_SYSTEM_PROMPT).toContain('Phase 4');
    });

    it('mentions memory tool names', () => {
      expect(CONSOLIDATION_SYSTEM_PROMPT).toContain('memory_read');
      expect(CONSOLIDATION_SYSTEM_PROMPT).toContain('memory_add');
      expect(CONSOLIDATION_SYSTEM_PROMPT).toContain('memory_replace');
      expect(CONSOLIDATION_SYSTEM_PROMPT).toContain('memory_remove');
    });

    it('uses live capacity and preserves factual memory boundaries', () => {
      expect(CONSOLIDATION_SYSTEM_PROMPT).toContain('memory_read');
      expect(CONSOLIDATION_SYSTEM_PROMPT).toContain('declarative facts');
      expect(CONSOLIDATION_SYSTEM_PROMPT).toContain('capacity');
      expect(CONSOLIDATION_SYSTEM_PROMPT).not.toMatch(/2200|1375|ZERO information loss/);
    });
  });

  describe('buildConsolidationUserPrompt', () => {
    it('returns fallback message when no turns provided', () => {
      const result = buildConsolidationUserPrompt([]);
      expect(result).toContain('No recent conversations');
      expect(result).toContain('memory_read');
    });

    it('formats turns with session id and timestamps', () => {
      const turns: DreamTurn[] = [
        {
          id: '1',
          sessionId: 'sess-1',
          conversationId: 'conv-1',
          userMessage: 'Hello world',
          assistantMessage: 'Hi there',
          model: { provider: 'test', model: 'test-model' },
          createdAt: '2026-06-20T10:00:00Z',
        },
      ];

      const result = buildConsolidationUserPrompt(turns);
      expect(result).toContain('sess-1');
      expect(result).toContain('2026-06-20T10:00:00Z');
      expect(result).toContain('Hello world');
      expect(result).toContain('Hi there');
    });

    it('respects the 8000 char limit', () => {
      const longMsg = 'x'.repeat(3000);
      const turns: DreamTurn[] = Array.from({ length: 10 }, (_, i) => ({
        id: String(i),
        sessionId: `sess-${i}`,
        conversationId: 'conv-1',
        userMessage: longMsg,
        assistantMessage: longMsg,
        model: { provider: 'test', model: 'test-model' },
        createdAt: '2026-06-20T10:00:00Z',
      }));

      const result = buildConsolidationUserPrompt(turns);
      expect(result.length).toBeLessThanOrEqual(8200);
    });

    it('includes evidence from both ends of a single oversized turn', () => {
      const prompt = buildConsolidationUserPrompt([
        {
          id: 'large',
          sessionId: 'sess',
          conversationId: 'sess',
          userMessage: 'My preference is tea. ' + 'detail '.repeat(2000),
          assistantMessage: 'Confirmed preference: tea.',
          model: { provider: 'test', model: 'test' },
          createdAt: '2026-10-31T00:00:00Z',
        },
      ]);
      expect(prompt.length).toBeLessThanOrEqual(8000);
      expect(prompt).toContain('My preference is tea.');
      expect(prompt).toContain('Confirmed preference: tea.');
      expect(prompt).toContain('history middle omitted');
    });

    it('includes every selected session when individual turns exceed the prompt budget', () => {
      const turns: DreamTurn[] = Array.from({ length: 32 }, (_, i) => ({
        id: String(i),
        sessionId: `project-${i}`,
        conversationId: 'conv',
        userMessage: `Preference-${i}: ` + 'x'.repeat(9000),
        assistantMessage: 'y'.repeat(9000) + ` Confirmed-${i}.`,
        model: { provider: 'test', model: 'test' },
        createdAt: '2026-06-20T10:00:00Z',
      }));
      const prompt = buildConsolidationUserPrompt(turns);
      expect(prompt.length).toBeLessThanOrEqual(8000);
      for (let i = 0; i < 32; i++) {
        expect(prompt).toContain(`Preference-${i}:`);
        expect(prompt).toContain(`Confirmed-${i}.`);
      }
    });

    it('includes instruction to begin with memory_read', () => {
      const turns: DreamTurn[] = [
        {
          id: '1',
          sessionId: 'sess-1',
          conversationId: 'conv-1',
          userMessage: 'test',
          assistantMessage: 'reply',
          model: { provider: 'test', model: 'test-model' },
          createdAt: '2026-06-20T10:00:00Z',
        },
      ];

      const result = buildConsolidationUserPrompt(turns);
      expect(result).toContain('Begin by calling memory_read');
    });
  });
});
