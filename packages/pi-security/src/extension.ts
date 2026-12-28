import { cliFeatureHost } from '@amaster.ai/pi-shared';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerFeature } from './feature.js';

export * from './feature.js';
export * from './gate.js';

export default function piSecurityExtension(pi: ExtensionAPI): void {
  registerFeature(cliFeatureHost(pi));
}
