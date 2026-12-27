import { cliFeatureHost } from '@amaster.ai/pi-shared';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { ChatBridge } from './bridge.js';
import { registerFeature } from './feature.js';

export * from './feature.js';

export default function piChannelsExtension(pi: ExtensionAPI): void {
  registerFeature(cliFeatureHost(pi), ChatBridge);
}
