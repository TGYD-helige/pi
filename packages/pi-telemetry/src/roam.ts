import type { RoamProfile } from '@amaster.ai/pi-shared';

export { registerFeature } from './feature.js';

export const profile = {
  selectModel: true,
  history: 'all',
  compaction: true,
  observe: 'pi-telemetry:llm',
} satisfies RoamProfile;
