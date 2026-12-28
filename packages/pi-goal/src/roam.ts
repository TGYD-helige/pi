import type { RoamProfile } from '@amaster.ai/pi-shared';

export { registerFeature } from './feature.js';

export const profile = {
  models: true,
  history: 'text',
  approval: true,
  continuation: true,
} satisfies RoamProfile;
