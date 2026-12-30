import type { RoamProfile } from '@amaster.ai/pi-shared';

export { registerFeature } from './feature.js';

export const profile = {
  selectModel: true,
  authorize: true,
  approval: true,
} satisfies RoamProfile;
