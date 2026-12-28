import { cliFeatureHost } from '@amaster.ai/pi-shared';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createExtractionRunner } from './background-extraction.js';
import { runDream } from './dream.js';
import type { PiMemoryExtensionConfig } from './feature.js';
import { registerFeature } from './feature.js';

export * from './feature.js';

export default function memoryExtension(
  pi: ExtensionAPI,
  injectedConfig?: PiMemoryExtensionConfig,
): void {
  registerFeature(cliFeatureHost(pi), injectedConfig, createExtractionRunner, (options) =>
    runDream(options),
  );
}
