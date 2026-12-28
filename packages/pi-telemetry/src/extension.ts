import { cliFeatureHost } from '@amaster.ai/pi-shared';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { TelemetryExtensionRuntime } from './feature.js';
import { registerFeature } from './feature.js';

export * from './feature.js';

export default function telemetryExtension(
  pi: ExtensionAPI,
  runtime?: TelemetryExtensionRuntime,
): void {
  registerFeature(cliFeatureHost(pi), runtime);
}
