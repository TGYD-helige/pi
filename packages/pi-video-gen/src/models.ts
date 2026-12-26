import { createModelLookup } from './model-index.js';
import { PROVIDERS, type VideoApiStyle } from './registry.js';
import type { BuiltInVideoModel } from './types.js';

const styles = Object.keys(PROVIDERS) as VideoApiStyle[];

/** Preserve the published model list order across providers. New entries append by default. */
export const BUILT_IN_VIDEO_MODELS: BuiltInVideoModel[] = styles
  .flatMap((provider) => PROVIDERS[provider].models.map((model) => ({ ...model, provider })))
  .sort(
    (a, b) => (a.listOrder ?? Number.MAX_SAFE_INTEGER) - (b.listOrder ?? Number.MAX_SAFE_INTEGER),
  )
  .map(({ listOrder: _order, ...model }) => model);

export const findBuiltInModel = createModelLookup(BUILT_IN_VIDEO_MODELS);
