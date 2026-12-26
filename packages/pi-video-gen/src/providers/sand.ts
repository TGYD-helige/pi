import { VideoGenError } from '../errors.js';

export { adapter, imageFormats } from './ark.js';

export const label = 'Sand AI';
export const baseUrl = 'https://api.sand.ai/compatible/ark/api/v3';

export function validateBaseUrl(url: string, settingsPath: string): void {
  if (URL.parse(url)?.protocol !== 'https:') {
    throw new VideoGenError(
      `"${settingsPath}" must use HTTPS for Sand AI.`,
      'config: Sand AI requires HTTPS',
    );
  }
}
