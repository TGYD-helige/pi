import { join } from 'node:path';
import type { RoamProfile, WorkHost } from '@amaster.ai/pi-shared';
import { resolveConfigDir, resolveHome } from '@amaster.ai/pi-shared/settings';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { type RunDreamOptions, runDream, sessionEntriesToTurns } from './dream.js';
import { registerFeature as register } from './feature.js';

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

export function registerFeature(host: WorkHost) {
  register(host, undefined, undefined, async (options) => {
    if (options.dreaming?.enabled === false) return false;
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
  });
}
