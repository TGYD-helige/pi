import * as ai from '@earendil-works/pi-ai';

// Pi 0.79's loader maps the root to a file and cannot resolve the /compat
// subpath. Its root already exports the dispatchers. New standalone pi-ai
// and Pi 0.80 expose them on /compat instead.
type Dispatch = Pick<typeof import('@earendil-works/pi-ai/compat'), 'complete' | 'streamSimple'>;
const root: Partial<Dispatch> = ai as Partial<Dispatch>;
export const dispatch: Dispatch =
  typeof root.streamSimple === 'function' && typeof root.complete === 'function'
    ? { complete: root.complete, streamSimple: root.streamSimple }
    : await import('@earendil-works/pi-ai/compat');
