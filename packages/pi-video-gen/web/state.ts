import { saveCanvasQuiet } from './api.js';
import type { StudioBoot, StudioNode, StudioState } from './types.js';

export const BOOT: StudioBoot = window.__PI_STUDIO_BOOT__ || {
  token: '',
  cwd: '',
  cwdName: 'workspace',
  defaultModel: 'seedance-2.6',
  projectTrusted: false,
  embed: false,
};

export const state: StudioState = {
  viewMode: 'canvas',
  tlSource: 'sequence',
  tlPlayheadSec: 0,
  tlPlaying: false,
  tlTimer: null,
  tlActiveStageKey: '',
  cwd: BOOT.cwd || '',
  doc: null,
  jobs: [],
  projects: [],
  dirty: false,
  docRev: 0,
  docInstanceId: 0,
  autosaveTimer: null,
  autosaveBlocked: false,
  savesSuspended: false,
  saveInFlight: null,
  runSubmitting: false,
  undoStack: [],
  panX: 0,
  panY: 0,
  zoom: 0.72,
  selectedId: null,
  dragCable: null,
  livePreviewIds: new Set<string>(),
  soundNodeId: null,
  activeRunJobId: null,
  runPollTimer: null,
  wiresRaf: 0,
  scrubRaf: 0,
  spawnSeq: 0,
  simTimes: new Map<string, number>(),
  simPlaying: new Set<string>(),
};

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

export function toast(msg: string): void {
  const el = byId('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

export function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function fmtTC(s: number): string {
  const v = Math.max(0, Number.isFinite(s) ? s : 0);
  return `00:${v.toFixed(1).padStart(4, '0')}`;
}

export function getNode(id: string | null | undefined): StudioNode | null {
  if (!id || !state.doc) return null;
  return state.doc.nodes.find((n) => n.id === id) ?? null;
}

export function pushUndoSnapshot(): void {
  if (!state.doc) return;
  state.undoStack.push(JSON.stringify(state.doc));
  if (state.undoStack.length > 30) state.undoStack.shift();
  byId('btnUndo')?.classList.toggle('hidden', state.undoStack.length === 0);
}

export function markDirty(skipAutosave = false): void {
  state.docRev += 1;
  state.dirty = true;
  byId('dirtyDot')?.classList.remove('hidden');
  if (skipAutosave || state.autosaveBlocked || state.savesSuspended) return;
  if (state.autosaveTimer !== null) clearTimeout(state.autosaveTimer);
  state.autosaveTimer = setTimeout(() => {
    if (state.dirty && state.doc && !state.autosaveBlocked && !state.savesSuspended) {
      void saveCanvasQuiet();
    }
  }, 1500);
}

export function clearDirty(expectedRev?: number): void {
  if (expectedRev !== undefined && state.docRev !== expectedRev) return;
  state.dirty = false;
  if (state.autosaveTimer !== null) clearTimeout(state.autosaveTimer);
  state.autosaveTimer = null;
  byId('dirtyDot')?.classList.add('hidden');
}

export function mediaUrl(filePath: string | undefined): string {
  if (!filePath) return '';
  if (BOOT.mediaRoute) return `${BOOT.mediaRoute}?path=${encodeURIComponent(filePath)}`;
  const base = window.__PI_STUDIO_MEDIA_ORIGIN__ || '';
  return `${base}/api/media?path=${encodeURIComponent(filePath)}`;
}

export function releaseMediaElements(root: Element | null): void {
  if (!root) return;
  root.querySelectorAll<HTMLMediaElement>('video, audio').forEach((el) => {
    try {
      el.pause();
      el.removeAttribute('src');
      el.load();
    } catch {
      // ignore media teardown errors
    }
  });
}

export function cleanupStudioTimers(): void {
  if (state.runPollTimer !== null) {
    clearTimeout(state.runPollTimer);
    state.runPollTimer = null;
  }
  if (state.tlTimer !== null) {
    clearInterval(state.tlTimer);
    state.tlTimer = null;
  }
  if (state.autosaveTimer !== null) {
    clearTimeout(state.autosaveTimer);
    state.autosaveTimer = null;
  }
  if (state.wiresRaf) {
    cancelAnimationFrame(state.wiresRaf);
    state.wiresRaf = 0;
  }
  if (state.scrubRaf) {
    cancelAnimationFrame(state.scrubRaf);
    state.scrubRaf = 0;
  }
  try {
    window.speechSynthesis?.cancel();
  } catch {
    // ignore speech teardown errors
  }
}
