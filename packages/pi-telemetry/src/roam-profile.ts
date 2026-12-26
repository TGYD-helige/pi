import type { RoamProfile } from '@amaster.ai/pi-shared';

export default {
  producers: ['pi-channels', 'pi-goal', 'pi-memory', 'pi-web-access'],
  selectModel: true,
  history: 'all',
  compaction: true,
  observe: 'pi-telemetry:llm',
} satisfies RoamProfile;
