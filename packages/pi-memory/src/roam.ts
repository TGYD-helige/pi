import { join } from 'node:path';
import type { RoamProfile, WorkHost } from '@amaster.ai/pi-shared';
import { resolveConfigDir, resolveHome } from '@amaster.ai/pi-shared/settings';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { runDream, sessionEntriesToTurns } from './dream.js';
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
    // Roam grants models and conversation history only when a task starts.
    host.onHistory((messages, currentModel) => {
      const entries = messages.map((message, index) => ({
        type: 'message',
        id: String(index),
        message,
      })) as SessionEntry[];
      void runDream({
        ...options,
        currentModel,
        sessionDir: join(
          resolveConfigDir(),
          'sessions',
          `--${process
            .cwd()
            .replace(/^[/\\]/, '')
            .replace(/[/\\:]/g, '-')}--`,
        ),
        stateDir: join(resolveHome(), 'roam', 'pi-memory', host.sessionId),
        recentTurns: sessionEntriesToTurns(entries, host.sessionId, undefined),
      }).catch(() => console.error('[pi-memory] Roam consolidation failed'));
    });
    return false;
  });
}
