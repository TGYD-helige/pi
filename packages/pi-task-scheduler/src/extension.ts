import { cliFeatureHost } from '@amaster.ai/pi-shared';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { PiSchedulerExtensionConfig } from './feature.js';
import { registerFeature } from './feature.js';

export * from './feature.js';

export default function taskSchedulerExtension(
  pi: ExtensionAPI,
  injectedConfig?: PiSchedulerExtensionConfig,
): void {
  registerFeature(cliFeatureHost(pi), injectedConfig);
}
