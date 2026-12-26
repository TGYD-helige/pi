import type { RoamProfile } from '@amaster.ai/pi-shared';

export { registerFeature } from './feature.js';

export const profile = { background: 'submit', selectModel: true } satisfies RoamProfile;
