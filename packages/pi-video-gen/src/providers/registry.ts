import type { VideoProviderAdapter } from '../types.js';
import * as modules from './registry.generated.js';

interface VideoProvider {
  readonly label: string;
  readonly baseUrl: string | undefined;
  validateBaseUrl?(url: string, settingsPath: string): void;
  /** Opt in only for existing providers behind fake-IP DNS. */
  readonly trustMediaHost?: true;
  readonly adapter: VideoProviderAdapter;
}

export type VideoApiStyle = keyof typeof modules;
export const PROVIDERS: Readonly<Record<VideoApiStyle, VideoProvider>> = modules;
