import type { RoamProfile, WorkHost } from '@amaster.ai/pi-shared';
import { registerFeature as register } from './feature.js';

export const profile = { approval: true, skills: true } satisfies RoamProfile;

export function registerFeature(host: WorkHost, skills: string) {
  register(host);
  host.listen('resources_discover', () => ({ skillPaths: [skills] }));
}
