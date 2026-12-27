import type { RoamProfile } from '@amaster.ai/pi-shared';

export { registerFeature } from './feature.js';

export const profile = {
  skills: true,
  warnings: [
    [
      'pi-wecom: wecom-cli 未认证',
      'Sign-in required. Run wecom-cli auth init --noninteractive on the Work machine.',
    ],
  ],
} satisfies RoamProfile;
