import type { RoamProfile } from '@amaster.ai/pi-shared';

export default {
  producers: [
    'pi-browser-use',
    'pi-channels',
    'pi-computer-use',
    'pi-goal',
    'pi-memory',
    'pi-web-access',
  ],
  selectModel: true,
  history: 'all',
  compaction: true,
  observe: 'pi-telemetry:llm',
} satisfies RoamProfile;
