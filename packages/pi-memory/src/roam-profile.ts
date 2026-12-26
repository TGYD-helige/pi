import type { RoamProfile } from '@amaster.ai/pi-shared';

export default {
  models: true,
  selectModel: true,
  history: 'turns',
  compaction: true,
  persist: true,
  trackWrites: ['memory_add', 'memory_replace', 'memory_remove'],
  sessionFiles: true,
} satisfies RoamProfile;
