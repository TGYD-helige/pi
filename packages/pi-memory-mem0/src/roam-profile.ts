import type { RoamProfile } from '@amaster.ai/pi-shared';

export default {
  approval: 'mem0',
  persist: true,
  archive: 'mem0-deferred-capture',
  external: ['mem0ai'],
} satisfies RoamProfile;
