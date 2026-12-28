import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ConsolidationModelRegistry } from './consolidation.js';
import {
  createSessionExtractionRunner,
  type ExtractionRunner,
  type ExtractionRunnerOptions,
} from './session-extraction.js';

export * from './session-extraction.js';

export function createExtractionRunner(opts: ExtractionRunnerOptions): ExtractionRunner {
  return createSessionExtractionRunner(opts, createFallbackRegistry);
}

async function createFallbackRegistry(): Promise<ConsolidationModelRegistry> {
  const modelRuntime = await ModelRuntime.create();
  return new ModelRegistry(modelRuntime);
}
