import { BOOT, clearDirty, state } from './state.js';
import type { StudioNode } from './types.js';

export async function apiGet<T = Record<string, unknown>>(path: string): Promise<T> {
  const res = await fetch(path, { cache: 'no-store' });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function apiPost<T = Record<string, unknown>>(
  path: string,
  body: unknown,
): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Studio-Token': BOOT.token || '',
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function saveCanvasQuiet(): Promise<boolean> {
  if (!state.doc || state.savesSuspended) return false;
  const rev = state.docRev;
  const run = (async () => {
    try {
      await apiPost('/api/canvas/save', state.doc);
      clearDirty(rev);
      return true;
    } catch {
      // Keep dirty indicator on failure
      return false;
    }
  })();
  state.saveInFlight = run;
  try {
    return await run;
  } finally {
    if (state.saveInFlight === run) state.saveInFlight = null;
  }
}

export async function flushPendingSave(): Promise<boolean> {
  if (state.autosaveTimer !== null) {
    clearTimeout(state.autosaveTimer);
    state.autosaveTimer = null;
  }
  if (state.saveInFlight) {
    await state.saveInFlight;
  }
  if (!state.dirty || !state.doc || state.autosaveBlocked) return true;
  return saveCanvasQuiet();
}

export function previewPathForNode(node: StudioNode): string {
  const jobId = state.doc?.jobId || '';
  if (node.type === 'hyperframes') {
    return `/api/preview/hyperframes?projectDir=${encodeURIComponent(node.projectDir || '')}&entry=${encodeURIComponent(node.entryPoint || 'index.html')}&jobId=${encodeURIComponent(jobId)}`;
  }
  return `/api/preview/remotion?projectDir=${encodeURIComponent(node.projectDir || '')}&compositionId=${encodeURIComponent(node.compositionId || 'Main')}&previewUrl=${encodeURIComponent(node.previewUrl || '')}&jobId=${encodeURIComponent(jobId)}`;
}

export async function mountCodePreviewIframe(
  iframeEl: HTMLIFrameElement,
  node: StudioNode,
): Promise<void> {
  const jobId = state.doc?.jobId || '';
  if (BOOT.previewRoute) {
    const kind = node.type === 'remotion' ? 'remotion' : 'hyperframes';
    const qs =
      kind === 'remotion'
        ? `kind=remotion&projectDir=${encodeURIComponent(node.projectDir || '')}&compositionId=${encodeURIComponent(node.compositionId || 'Main')}&previewUrl=${encodeURIComponent(node.previewUrl || '')}&jobId=${encodeURIComponent(jobId)}`
        : `kind=hyperframes&projectDir=${encodeURIComponent(node.projectDir || '')}&entry=${encodeURIComponent(node.entryPoint || 'index.html')}&jobId=${encodeURIComponent(jobId)}`;
    iframeEl.src = `${BOOT.previewRoute}?${qs}`;
    return;
  }
  const relPath = previewPathForNode(node);
  const base = window.__PI_STUDIO_MEDIA_ORIGIN__ || '';
  iframeEl.src = `${base}${relPath}`;
}
