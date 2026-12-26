import type { VideoApiStyle, VideoProviderAdapter } from '../types.js';
import { arkAdapter } from './ark.js';
import { dashscopeAdapter } from './dashscope.js';
import { klingAdapter } from './kling.js';
import { looplingAdapter } from './loopling.js';
import { minimaxAdapter } from './minimax.js';
import { newapiAdapter } from './newapi.js';
import { openrouterAdapter } from './openrouter.js';

/** Registered provider wire adapters. */
export const ADAPTERS: Record<VideoApiStyle, VideoProviderAdapter> = {
  ark: arkAdapter,
  sand: arkAdapter,
  dashscope: dashscopeAdapter,
  kling: klingAdapter,
  loopling: looplingAdapter,
  minimax: minimaxAdapter,
  newapi: newapiAdapter,
  openrouter: openrouterAdapter,
};
