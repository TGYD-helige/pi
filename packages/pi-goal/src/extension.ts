import { cliFeatureHost } from '@amaster.ai/pi-shared';
import type { ExtensionAPI, SessionEntry } from '@earendil-works/pi-coding-agent';
import { buildSessionContext } from '@earendil-works/pi-coding-agent';
import type { PiGoalExtensionConfig } from './feature.js';
import { registerFeature } from './feature.js';

export * from './feature.js';

export default function goalExtension(
  pi: ExtensionAPI,
  injectedConfig?: PiGoalExtensionConfig,
): void {
  pi.registerFlag('goal', {
    description:
      'Set a goal at startup — Pi keeps working until the condition is met. Pass a condition, or an empty string to derive one from context.',
    type: 'string',
  });

  registerFeature(cliFeatureHost(pi), injectedConfig, (sm) =>
    buildSessionContext(sm.getEntries() as SessionEntry[], sm.getLeafId() ?? null),
  );
}
