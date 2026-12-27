import { fileURLToPath } from 'node:url';
import { cliFeatureHost } from '@amaster.ai/pi-shared';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerFeature } from './feature.js';

export * from './feature.js';

export default function piDingTalkExtension(pi: ExtensionAPI): void {
  registerFeature(cliFeatureHost(pi), fileURLToPath(new URL('../skills', import.meta.url)));
}
