import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildConsolidationUserPrompt,
  CONSOLIDATION_SYSTEM_PROMPT,
  type DreamTurn,
  runConsolidation,
} from '../consolidation.js';
import { runDream } from '../dream.js';
import { MemoryStore } from '../store.js';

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

    it.each([
      false,
      true,
    ])('cancels an in-flight Agent without applying a late write (outcomes: %s)', async (includeOutcomes) => {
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
          ...(includeOutcomes ? { authorizeEvidence: async () => true } : {}),
          turns: includeOutcomes
            ? [
                {
                  id: 'verify',
                  sessionId: 'session',
                  conversationId: 'session',
                  userMessage: 'Check the runtime requirement.',
                  assistantMessage: 'Checked.',
                  createdAt: '2026-06-20T10:00:00Z',
                  model: { provider: model.provider, model: model.id },
                  toolResults: [{ toolName: 'check_runtime', isError: false }],
                },
              ]
            : [],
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

    it.each([
      'revoked',
      'cancelled',
    ])('stops before replaying tool evidence when authorization is %s', async (reason) => {
      const provider = registerFauxProvider({ provider: 'pi-memory-evidence-approval' });
      const model = provider.getModel();
      const controller = new AbortController();
      let approved = true;
      const authorizeEvidence = vi.fn(async (signal?: AbortSignal) => {
        if (approved) return true;
        if (reason === 'revoked') return false;
        controller.abort();
        expect(signal?.aborted).toBe(true);
        return true;
      });
      provider.setResponses([
        (context) => {
          expect(JSON.stringify(context.messages)).not.toContain('check_runtime');
          approved = false;
          return fauxAssistantMessage(
            fauxToolCall('dream_read_evidence', { sessionId: 'session', turnId: 'verify' }),
            { stopReason: 'toolUse' },
          );
        },
        () => fauxAssistantMessage('No changes needed.'),
      ]);
      try {
        await expect(
          runConsolidation({
            memoryDir,
            authorizeEvidence,
            signal: controller.signal,
            turns: [
              {
                id: 'verify',
                sessionId: 'session',
                conversationId: 'session',
                userMessage: 'Check the runtime requirement.',
                assistantMessage: 'Checked.',
                createdAt: '2026-06-20T10:00:00Z',
                model: { provider: model.provider, model: model.id },
                toolResults: [{ toolName: 'check_runtime', isError: false }],
              },
            ],
            modelConfig: { provider: model.provider, model: model.id },
            modelRegistry: {
              find: () => model,
              getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
            },
          }),
        ).rejects.toMatchObject(
          reason === 'revoked'
            ? { name: 'ValidationError', errorCategory: 'configuration_error' }
            : { name: 'AbortError' },
        );
        expect(authorizeEvidence).toHaveBeenCalledTimes(2);
        expect(provider.state.callCount).toBe(1);
        await expect(readFile(path.join(memoryDir, 'MEMORY.md'), 'utf8')).rejects.toMatchObject({
          code: 'ENOENT',
        });
      } finally {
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

    it('uses the configured live memory limit during the evidence pass', async () => {
      const provider = registerFauxProvider({ provider: 'pi-memory-limited-consolidation' });
      const model = provider.getModel();
      provider.setResponses([
        () =>
          fauxAssistantMessage(
            fauxToolCall('memory_add', {
              target: 'memory',
              content: 'The project requires versioned backend contracts.',
            }),
            { stopReason: 'toolUse' },
          ),
        () => fauxAssistantMessage('Finished.'),
      ]);
      try {
        await expect(
          runConsolidation({
            memoryDir,
            memoryLimits: { memoryCharLimit: 40, userCharLimit: 100 },
            authorizeEvidence: async () => true,
            turns: [
              {
                id: 'verify',
                sessionId: 'session',
                conversationId: 'session',
                userMessage: 'For the record, our project requires versioned backend contracts.',
                assistantMessage: 'Understood.',
                createdAt: '2026-06-20T10:00:00Z',
                model: { provider: model.provider, model: model.id },
                toolResults: [{ toolName: 'check_contracts', isError: false }],
              },
            ],
            modelConfig: { provider: model.provider, model: model.id },
            modelRegistry: {
              find: () => model,
              getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
            },
          }),
        ).rejects.toThrow(/memory tool failed/);
        const live = new MemoryStore({ dir: memoryDir });
        expect((await live.read('memory')).entries).toEqual([]);
      } finally {
        provider.unregister();
      }
    });

    it('persists an explicit user correction through the normal consolidation loop', async () => {
      const provider = registerFauxProvider({ provider: 'pi-memory-test' });
      const model = provider.getModel();
      const store = new MemoryStore({ dir: memoryDir });
      const before = 'The user normally prefers PDF reports.';
      const after = 'The user normally prefers plain text reports.';
      const correction = 'Correction for future reports: I normally want plain text, not PDF.';
      await store.add('user', before);
      provider.setResponses([
        (context, options) => {
          expect(getCurrentSystemPrompt(context.messages)).toBe(CONSOLIDATION_SYSTEM_PROMPT);
          expect(getCurrentTools(context.messages).map((tool) => tool.name)).toContain(
            'memory_replace',
          );
          expect(options).toMatchObject({ apiKey: 'test-key' });
          expect(JSON.stringify(context.messages)).toContain(correction);
          return fauxAssistantMessage(
            fauxToolCall('memory_replace', { target: 'user', oldText: before, newContent: after }),
            { stopReason: 'toolUse' },
          );
        },
        (context) => {
          expect(context.messages.at(-1)).toMatchObject({
            role: 'toolResult',
            toolName: 'memory_replace',
            isError: false,
          });
          return fauxAssistantMessage('Saved.');
        },
      ]);
      try {
        expect(
          await runConsolidation({
            memoryDir,
            turns: [
              {
                id: 'turn',
                sessionId: 'session',
                conversationId: 'session',
                userMessage: correction,
                assistantMessage: 'Understood.',
                createdAt: '2026-06-20T10:00:00Z',
                model: { provider: model.provider, model: model.id },
              },
            ],
            modelConfig: { provider: model.provider, model: model.id },
            modelRegistry: {
              find: () => model,
              getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
            },
          }),
        ).toBe(true);
        expect(await readFile(path.join(memoryDir, 'USER.md'), 'utf8')).toBe(after);
        expect(provider.state.callCount).toBe(2);
      } finally {
        provider.unregister();
      }
    });

    it('exposes only recorded execution status from matched approved calls in the project pass', async () => {
      const provider = registerFauxProvider({ provider: 'pi-memory-dream-evidence' });
      const model = provider.getModel();
      const sessionDir = path.join(memoryDir, 'sessions');
      const session = SessionManager.create(memoryDir, sessionDir);
      const timestamp = Date.now();
      const turnId = session.appendMessage({
        role: 'user',
        content: 'Verify the project Node requirement.',
        timestamp,
      });
      session.appendMessage(
        fauxAssistantMessage(
          [
            fauxToolCall('check_runtime', { query: 'Original arguments.' }, { id: 'runtime' }),
            fauxToolCall('check_status', {}, { id: 'status' }),
            fauxToolCall('unapproved_tool', {}, { id: 'other' }),
          ],
          { stopReason: 'toolUse', timestamp },
        ),
      );
      for (const [toolName, toolCallId, isError] of [
        ['check_runtime', 'runtime', false],
        ['check_status', 'status', true],
        ['check_status', 'orphan', false],
        ['unapproved_tool', 'other', false],
      ] as const) {
        session.appendMessage({
          role: 'toolResult',
          toolName,
          toolCallId,
          content: [{ type: 'text', text: 'Unverified result text.' }],
          details: { output: 'Original output.' },
          isError,
          timestamp,
        });
      }
      session.appendMessage(fauxAssistantMessage('I checked the project requirement.'));
      provider.setResponses([
        (context) => {
          const prompt = JSON.stringify(context.messages);
          expect(prompt).toContain(turnId);
          expect(prompt).not.toContain('[tools]');
          return fauxAssistantMessage('No transcript changes.');
        },
        (context) => {
          expect(JSON.stringify(context.messages)).toContain(`turn ${turnId} [tools]`);
          return fauxAssistantMessage(
            fauxToolCall('dream_read_evidence', { sessionId: session.getSessionId(), turnId }),
            { stopReason: 'toolUse' },
          );
        },
        (context) => {
          const result = context.messages.at(-1);
          if (result?.role !== 'toolResult' || result.content[0]?.type !== 'text') {
            throw new Error('Expected text evidence');
          }
          expect(JSON.parse(result.content[0].text).toolResults).toEqual([
            { toolName: 'check_runtime', isError: false },
            { toolName: 'check_status', isError: true },
          ]);
          expect(JSON.stringify(context.messages)).not.toMatch(
            /Unverified result text|Original output|Original arguments/,
          );
          return fauxAssistantMessage('No memory change needed.');
        },
      ]);
      try {
        await expect(
          runDream({
            sessionDir,
            memoryDir,
            dreaming: {
              minTurnsSinceLastRun: 1,
              toolEvidenceTools: ['check_runtime', 'check_status'],
              model: { provider: model.provider, model: model.id },
            },
            modelRegistry: {
              find: () => model,
              getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
            },
          }),
        ).resolves.toBe(true);
        expect(provider.state.callCount).toBe(3);
      } finally {
        provider.unregister();
      }
    });

    it('only returns evidence for displayed turns and does not expand their transcript', async () => {
      const provider = registerFauxProvider({ provider: 'pi-memory-visible-evidence' });
      const model = provider.getModel();
      const turns: DreamTurn[] = Array.from({ length: 32 }, (_, session) =>
        Array.from({ length: 5 }, (_, turn) => ({
          id: `turn-${turn}`,
          sessionId: `session-${session}`,
          conversationId: `session-${session}`,
          userMessage: `Shown opening. ${'detail '.repeat(35)}unshown-user-text ${'details '.repeat(150)}`,
          assistantMessage: 'Checked.',
          model: { provider: model.provider, model: model.id },
          createdAt: '2026-06-20T10:00:00Z',
        })),
      ).flat();
      provider.setResponses([
        (context) => {
          const prompt = JSON.stringify(context.messages);
          expect(prompt).toContain('turn turn-0');
          expect(prompt).not.toContain('unshown-user-text');
          return fauxAssistantMessage(
            fauxToolCall('dream_read_evidence', { sessionId: 'session-0', turnId: 'turn-2' }),
            { stopReason: 'toolUse' },
          );
        },
        (context) => {
          expect(context.messages.at(-1)).toMatchObject({
            content: [{ text: '{"kind":"turn_unavailable"}' }],
          });
          return fauxAssistantMessage(
            fauxToolCall('dream_read_evidence', { sessionId: 'session-0', turnId: 'turn-0' }),
            { stopReason: 'toolUse' },
          );
        },
        (context) => {
          const evidence = JSON.stringify(context.messages.at(-1));
          expect(evidence).toContain('Shown opening.');
          expect(evidence).not.toContain('unshown-user-text');
          return fauxAssistantMessage('No memory change needed.');
        },
      ]);
      try {
        await expect(
          runConsolidation({
            memoryDir,
            turns,
            modelConfig: { provider: model.provider, model: model.id },
            modelRegistry: {
              find: () => model,
              getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
            },
          }),
        ).resolves.toBe(true);
      } finally {
        provider.unregister();
      }
    });

    it.each([
      false,
      true,
    ])('projects only bounded approved tool outcomes (%s)', async (approved) => {
      const provider = registerFauxProvider({ provider: 'pi-memory-bounded-evidence' });
      const model = provider.getModel();
      const extraResult = {
        toolName: 'check_runtime',
        isError: false,
        excerpt: 'Unverified result text.',
        details: { output: 'Original output.' },
        arguments: { query: 'Original arguments.' },
      };
      provider.setResponses([
        (context) => {
          const prompt = JSON.stringify(context.messages);
          expect(prompt).toContain('### Session ~1');
          expect(prompt).toContain(approved ? 'turn ~1 [tools]' : 'turn ~1');
          expect(prompt.includes('[tools]')).toBe(approved);
          expect(prompt).not.toContain('Unverified result text.');
          return fauxAssistantMessage(
            fauxToolCall('dream_read_evidence', { sessionId: '~1', turnId: '~1' }),
            { stopReason: 'toolUse' },
          );
        },
        (context) => {
          const result = context.messages.at(-1);
          if (result?.role !== 'toolResult' || result.content[0]?.type !== 'text') {
            throw new Error('Expected text evidence');
          }
          const evidence = JSON.parse(result.content[0].text);
          expect(evidence.toolResults).toEqual(
            approved
              ? [
                  { toolName: 'check_runtime', isError: false },
                  { toolName: 'check_status', isError: true },
                ]
              : [],
          );
          expect(result.content[0].text).not.toMatch(
            /Unverified result text|Original output|Original arguments/,
          );
          return fauxAssistantMessage('No memory change needed.');
        },
      ]);
      try {
        await expect(
          runConsolidation({
            memoryDir,
            ...(approved ? { authorizeEvidence: async () => true } : {}),
            turns: [
              {
                id: 't'.repeat(8000),
                sessionId: 's'.repeat(8000),
                conversationId: 'project',
                userMessage: 'Check the configuration.',
                assistantMessage: 'Checked.',
                createdAt: new Date().toISOString(),
                model: { provider: model.provider, model: model.id },
                toolResults: [
                  { toolName: 'previous', isError: false },
                  extraResult,
                  { toolName: 'invalid name', isError: false },
                  { toolName: 'check_status', isError: true },
                ],
              },
            ],
            modelConfig: { provider: model.provider, model: model.id },
            modelRegistry: {
              find: () => model,
              getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
            },
          }),
        ).resolves.toBe(true);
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

    it('gives duplicate lookup pairs distinct references within the batch', () => {
      const turns: DreamTurn[] = ['First transcript', 'Second transcript'].map((userMessage) => ({
        id: 'turn',
        sessionId: 'copied-session',
        conversationId: 'copied-session',
        userMessage,
        assistantMessage: 'Checked.',
        model: { provider: 'test', model: 'test' },
        createdAt: '2026-06-20T10:00:00Z',
      }));

      const prompt = buildConsolidationUserPrompt(turns);
      expect(prompt).toContain('turn turn\nUser: First transcript');
      expect(prompt).toContain('turn ~2\nUser: Second transcript');
    });

    it('presents separate sessions when their recorded header IDs match', () => {
      const turns: DreamTurn[] = ['first-file', 'second-file'].map((sourceFile) => ({
        id: 'turn',
        sessionId: 'same-header',
        conversationId: 'same-header',
        sourceFile,
        userMessage: 'Check the result.',
        assistantMessage: 'Checked.',
        model: { provider: 'test', model: 'test-model' },
        createdAt: '2026-06-20T10:00:00Z',
      }));
      const prompt = buildConsolidationUserPrompt(turns);
      expect(prompt).toContain('### Session same-header');
      expect(prompt).toContain('### Session ~1');
      expect(prompt).not.toMatch(/first-file|second-file/);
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

    it('keeps the lookup ID of a visible conclusion in a long multi-turn session', () => {
      const turns: DreamTurn[] = ['first', 'latest'].map((id) => ({
        id,
        sessionId: 'project',
        conversationId: 'project',
        userMessage: 'detail '.repeat(1400),
        assistantMessage: `Conclusion from ${id}.`,
        model: { provider: 'test', model: 'test-model' },
        createdAt: '2026-06-20T10:00:00Z',
      }));

      const prompt = buildConsolidationUserPrompt(turns);
      expect(prompt).toMatch(/turn latest.*Conclusion from latest/s);
      expect(prompt.length).toBeLessThanOrEqual(8000);
    });

    it.each([
      2, 5,
    ])('keeps opening evidence and latest conclusions across 32 sessions with %i turns each', (turnCount) => {
      const ids = [
        'older',
        ...Array.from({ length: turnCount - 2 }, (_, i) => `middle${i}`),
        'newer',
      ];
      const turns: DreamTurn[] = Array.from({ length: 32 }, (_, i) =>
        ids.map((id) => ({
          id: `${id}-${i}`,
          sessionId: `c5c92e26-1782-49d9-85ff-${String(i).padStart(12, '0')}`,
          conversationId: 'conv',
          userMessage: `${id === 'older' ? 'Use pnpm. ' : ''}${'detail '.repeat(1400)}`,
          toolResults: [{ toolName: 'check', isError: false }],
          assistantMessage: `Finished ${id}.`,
          model: { provider: 'test', model: 'test-model' },
          createdAt: '2026-06-20T10:00:00Z',
        })),
      ).flat();

      const prompt = buildConsolidationUserPrompt(turns);
      expect(prompt.length).toBeLessThanOrEqual(8000);
      expect(prompt.match(/turn older-/g)).toHaveLength(32);
      expect(prompt.match(/turn newer-/g)).toHaveLength(32);
      expect(prompt.match(/Use pnpm\./g)).toHaveLength(32);
      expect(prompt.match(/Finished newer\./g)).toHaveLength(32);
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
