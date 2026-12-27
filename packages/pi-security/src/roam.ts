import type { RoamProfile } from '@amaster.ai/pi-shared';

export { registerFeature } from './feature.js';

export const profile = {
  selectModel: true,
  authorize: true,
  approval: true,
  commandPolicies: ['pi-memory', 'pi-memory-mem0', 'pi-task-scheduler', 'pi-teamwork'],
} satisfies RoamProfile;
