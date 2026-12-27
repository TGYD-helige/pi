import { join } from 'node:path';
import type { FeatureContext, RoamProfile, WorkHost } from '@amaster.ai/pi-shared';
import { loadPiSettingsAsync, resolveConfigDir, resolveHome } from '@amaster.ai/pi-shared/settings';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { authorizePiToolCall, resolvePiSecurityConfig } from '../../pi-security/src/feature.js';
import { type RunDreamOptions, runDream, sessionEntriesToTurns } from './dream.js';
import { type PiMemoryExtensionConfig, registerFeature as register } from './feature.js';
import type { ExtractionRunnerOptions } from './session-extraction.js';

export const profile = {
  models: true,
  selectModel: true,
  history: 'turns',
  compaction: true,
  persist: true,
  commandPolicies: ['pi-memory'],
  trackWrites: ['memory_add', 'memory_replace', 'memory_remove'],
  sessionFiles: true,
} satisfies RoamProfile;

// Sub-agent tools run outside Roam ToolTask. Recheck the Work settings and policy
// before each call without carrying the foreground user's approvals into the job.
function backgroundPolicy(
  ctx: FeatureContext,
  kind: 'dream' | 'extract',
): NonNullable<ExtractionRunnerOptions['beforeToolCall']> {
  return async ({ toolCall, args }, parent) => {
    const signal = AbortSignal.any([AbortSignal.timeout(5000), ...(parent ? [parent] : [])]);
    const config = await loadPiSettingsAsync<PiMemoryExtensionConfig>('pi-memory', {
      cwd: ctx.cwd,
      projectTrusted: false,
      signal,
    });
    if (kind === 'dream' ? config.dreaming?.enabled !== true : !config.extractionModel) {
      return {
        block: true,
        reason: '[tool_call_blocked] Background memory operation is disabled.',
      };
    }
    const blocked = await authorizePiToolCall(
      { toolCallId: toolCall.id, toolName: toolCall.name, input: args as Record<string, unknown> },
      { ...ctx, signal, hasUI: false },
      { settingsBacked: true, config: resolvePiSecurityConfig(), auditLog: [], grants: [] },
    );
    signal.throwIfAborted();
    return blocked;
  };
}

export function registerFeature(host: WorkHost) {
  register(
    host,
    undefined,
    undefined,
    async (options) => {
      if (options.dreaming?.enabled !== true) return false;
      const sessionDir = join(
        resolveConfigDir(),
        'sessions',
        `--${process
          .cwd()
          .replace(/^[/\\]/, '')
          .replace(/[/\\:]/g, '-')}--`,
      );
      const stateDir = join(resolveHome(), 'roam', 'pi-memory', host.sessionId);

      // Each input supplies a complete history window. Keep only the latest while a pass holds the lock.
      let running = false;
      let pending: RunDreamOptions | undefined;
      host.onHistory(async (messages, currentModel) => {
        if (options.signal?.aborted) return;
        pending = {
          ...options,
          currentModel,
          sessionDir,
          stateDir,
          historyCapturedAt: Date.now(),
          // Decode off the prompt path, only if the conversation checkpoint is due.
          get recentTurns() {
            const entries = messages.map((message, index) => ({
              type: 'message',
              id: String(index),
              message,
            })) as SessionEntry[];
            return sessionEntriesToTurns(entries, host.sessionId, undefined);
          },
        };
        if (running) return;
        running = true;
        while (pending) {
          const pass = pending;
          pending = undefined;
          try {
            await runDream(pass);
          } catch {
            if (!options.signal?.aborted) console.error('[pi-memory] Roam consolidation failed');
          }
        }
        running = false;
      });
      return false;
    },
    backgroundPolicy,
  );
}
