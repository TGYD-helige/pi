import { cliFeatureHost } from '@amaster.ai/pi-shared';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { ChatBridge } from './bridge.js';
import { registerFeature } from './feature.js';

export * from './feature.js';

export default function piChannelsExtension(pi: ExtensionAPI): void {
  // Pi's event bus returns before asynchronous channel:receive listeners finish.
  registerFeature(cliFeatureHost(pi), ChatBridge, 5000);
}
