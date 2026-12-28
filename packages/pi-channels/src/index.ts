import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { cliFeatureHost } from '@amaster.ai/pi-shared';
import { resolveConfigDir } from '@amaster.ai/pi-shared/settings';
import { type ExtensionAPI, ProjectTrustStore } from '@earendil-works/pi-coding-agent';
import { ChatBridge } from './bridge.js';
import { registerFeature } from './feature.js';

export * from './feature.js';

export default function piChannelsExtension(pi: ExtensionAPI): void {
  registerFeature(cliFeatureHost(pi), ChatBridge, {
    // Pi's event bus returns before asynchronous channel:receive listeners finish.
    receiveImageLifetimeMs: 5000,
    canCaptureScopedRoute(cwd) {
      // Never fall back to the owner's agent or parent settings for another workspace.
      return (
        new ProjectTrustStore(resolveConfigDir()).get(cwd) === true &&
        existsSync(join(cwd, '.pi', 'settings.json'))
      );
    },
  });
}
