import { apiGet, apiPost, flushPendingSave, saveCanvasQuiet } from './api.js';
import {
  applyTransform,
  deleteNode,
  fitCanvas,
  renderBottomDock,
  renderNodes,
  renderWires,
  selectNode,
  spawnNode,
} from './canvas.js';
import {
  BOOT,
  byId,
  cleanupStudioTimers,
  clearDirty,
  esc,
  markDirty,
  state,
  toast,
} from './state.js';
import {
  getTimelineSegments,
  renderTimelineStage,
  renderTimelineView,
  startFallbackTickForDraftShot,
  stopTimelinePlay,
  syncTimelinePlayheadUI,
} from './timeline.js';
import type {
  StudioCanvasDocument,
  StudioJobItem,
  StudioNode,
  StudioNodeType,
  StudioProjectItem,
} from './types.js';

function setTheme(mode: 'flora' | 'weave'): void {
  if (state.doc) state.doc.theme = mode;
  const isLight = mode !== 'flora';
  document.documentElement.className = isLight ? 'theme-weave' : 'theme-flora';
  byId('iconSun')?.classList.toggle('hidden', !isLight);
  byId('iconMoon')?.classList.toggle('hidden', isLight);
}

function setViewMode(mode: 'canvas' | 'timeline'): void {
  state.viewMode = mode;
  const isTl = mode === 'timeline';
  byId('btnViewCanvas')?.classList.toggle('active', !isTl);
  byId('btnViewTimeline')?.classList.toggle('active', isTl);
  byId('timelineView')?.classList.toggle('hidden', !isTl);
  byId('world')?.classList.toggle('hidden', isTl);
  document.querySelector('aside.left-rail')?.classList.toggle('hidden', isTl);
  document.querySelector('.zoom-pill')?.classList.toggle('hidden', isTl);
  if (isTl) {
    byId('bottomDock')?.classList.add('hidden');
    renderTimelineView();
  } else {
    stopTimelinePlay();
    renderBottomDock();
    fitCanvas();
  }
}

export function updateHeaderStatus(): void {
  const nodes = state.doc?.nodes || [];
  const vids = nodes.filter((n) => n.type === 'video');
  const done = vids.filter((n) => n.status === 'done' || n.status === 'local').length;
  const amb = vids.filter((n) => n.status === 'ambiguous').length;
  const el = byId('statusSummary');
  if (el) {
    el.textContent = amb ? `${done} 就绪 · ${amb} 待核验` : `${done}/${vids.length} 镜头就绪`;
  }
}

function renderJobSelector(): void {
  const sel = byId<HTMLSelectElement>('jobSelect');
  if (!sel) return;
  const curJob = state.doc?.jobId || '';
  sel.innerHTML = [
    `<option value="">workflow.canvas.json</option>`,
    ...state.jobs.map(
      (j) =>
        `<option value="${esc(j.jobId)}" ${j.jobId === curJob ? 'selected' : ''}>${esc(j.jobId)} (${j.shotsDone}/${j.shotsTotal})</option>`,
    ),
  ].join('');
}

function performUndo(): void {
  if (!state.undoStack.length) return;
  const prevRaw = state.undoStack.pop();
  byId('btnUndo')?.classList.toggle('hidden', state.undoStack.length === 0);
  if (!prevRaw) return;
  try {
    state.doc = JSON.parse(prevRaw) as StudioCanvasDocument;
    markDirty();
    renderNodes();
    renderWires();
    if (state.viewMode === 'timeline') renderTimelineView();
    toast('已撤销上一步操作');
  } catch {
    // ignore corrupt undo snapshot
  }
}

function resetActiveRunState(): void {
  if (state.runPollTimer !== null) {
    clearTimeout(state.runPollTimer);
    state.runPollTimer = null;
  }
  state.activeRunJobId = null;
  state.runSubmitting = false;
  const runText = byId('runAllText');
  if (runText) runText.textContent = '运行工作流';
}

async function mergeJobResultsIntoCanvas(opts: {
  jobId: string;
  isSingleShot: boolean;
  targetNodeId?: string;
  originDocId: number;
  originCwd: string;
}): Promise<void> {
  const { jobId, isSingleShot, targetNodeId, originDocId, originCwd } = opts;
  let merged = false;
  try {
    const bundle = await apiGet<{ canvas: StudioCanvasDocument }>(
      `/api/jobs/${encodeURIComponent(jobId)}`,
    );
    // Abort merge if the user switched jobs or workspaces while the run was finishing
    if (!state.doc || state.docInstanceId !== originDocId || state.cwd !== originCwd) return;

    const byShotId = new Map<string, StudioNode>();
    for (const bn of bundle.canvas.nodes) {
      if (bn.type === 'video' && bn.shotId) byShotId.set(bn.shotId, bn);
    }
    for (const cur of state.doc.nodes) {
      if (cur.type !== 'video') continue;
      if (isSingleShot && targetNodeId && cur.id !== targetNodeId) continue;
      const key = cur.shotId || cur.id;
      const updated = byShotId.get(key);
      if (!updated) continue;
      cur.status = updated.status;
      cur.sourceJobId = jobId;
      cur.resumePending = false;
      if (updated.videoPath) cur.videoPath = updated.videoPath;
      cur.taskId = updated.taskId;
      cur.error = updated.error;
      if (updated.status === 'done' || updated.status === 'local') {
        cur.reuseExisting = true;
      }
      merged = true;
    }
    if (!isSingleShot) {
      const updatedMaster = bundle.canvas.nodes.find((n) => n.type === 'master');
      const curMaster = state.doc.nodes.find((n) => n.type === 'master');
      if (curMaster && updatedMaster?.finalVideoPath) {
        curMaster.finalVideoPath = updatedMaster.finalVideoPath;
        curMaster.meta = updatedMaster.meta;
        merged = true;
      }
    }
  } catch {
    // ignore if job manifest was not written yet
  }
  if (!state.doc || state.docInstanceId !== originDocId || state.cwd !== originCwd) return;

  if (merged) {
    markDirty(true);
    void saveCanvasQuiet();
  }
  try {
    const st = await apiGet<{ jobs?: StudioJobItem[] }>('/api/state');
    if (state.cwd === originCwd) state.jobs = st.jobs || [];
  } catch {
    // non-fatal
  }
  renderJobSelector();
  renderNodes();
  if (state.viewMode === 'timeline') renderTimelineView();
  else renderWires();
}

export async function resumeShotJob(n: StudioNode): Promise<void> {
  const jobId = n.sourceJobId || state.doc?.jobId;
  if (!jobId || !state.doc) {
    toast('当前镜头没有可恢复的 jobId');
    return;
  }
  if (state.activeRunJobId || state.runSubmitting) {
    toast('已有任务正在执行，请稍后再试');
    return;
  }
  state.runSubmitting = true;
  try {
    await apiPost(`/api/jobs/${encodeURIComponent(jobId)}/resume`, {});
    n.resumePending = false;
    const isSingle = Boolean(n.sourceJobId && n.sourceJobId !== state.doc.jobId);
    startPollingRun({
      jobId,
      label: `恢复 ${n.shotId || n.id}`,
      isSingleShot: isSingle,
      ...(isSingle ? { targetNodeId: n.id } : {}),
    });
  } catch (err) {
    n.resumePending = true;
    renderNodes();
    if (state.viewMode === 'timeline') renderTimelineView();
    toast(err instanceof Error ? err.message : String(err));
  } finally {
    state.runSubmitting = false;
  }
}

export async function recoverAmbiguousNode(n: StudioNode): Promise<void> {
  const jobId = n.sourceJobId || state.doc?.jobId;
  if (!jobId || !state.doc) {
    toast('当前画布尚未关联已落盘的 jobId');
    return;
  }
  const input = window.prompt(
    `镜头 ${n.shotId || n.id} 处于超时待核验状态。\n输入远端 taskId 以接管（adopt），或输入 "reset" 重置后重跑：`,
    n.taskId || '',
  );
  if (input === null) return;
  const trimmed = input.trim();
  const action = trimmed.toLowerCase() === 'reset' ? 'reset' : 'adopt';
  try {
    await apiPost(`/api/jobs/${encodeURIComponent(jobId)}/recover`, {
      shotId: n.shotId || n.id,
      action,
      ...(action === 'adopt' ? { taskId: trimmed } : {}),
    });
    n.status = action === 'reset' ? 'pending' : 'submitted';
    n.sourceJobId = jobId;
    if (action === 'adopt') n.taskId = trimmed;
    n.resumePending = true;
    renderNodes();
    if (state.viewMode === 'timeline') renderTimelineView();
    if (!state.activeRunJobId && !state.runSubmitting) {
      await resumeShotJob(n);
    } else {
      toast(
        action === 'reset'
          ? `已重置镜头 ${n.shotId}，点击「恢复运行」继续`
          : `已接管远端任务 ${trimmed}，点击「恢复运行」继续`,
      );
    }
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err));
  }
}

function startPollingRun(opts: {
  jobId: string;
  label: string;
  isSingleShot: boolean;
  targetNodeId?: string;
}): void {
  const { jobId, label, isSingleShot, targetNodeId } = opts;
  const originDocId = state.docInstanceId;
  const originCwd = state.cwd;
  state.activeRunJobId = jobId;
  const runText = byId('runAllText');
  if (runText) runText.textContent = '执行中…';
  renderWires();
  toast(`已启动 ${label}: ${jobId}`);

  if (state.runPollTimer !== null) clearTimeout(state.runPollTimer);
  const pollOnce = async () => {
    const activeId = state.activeRunJobId;
    if (!activeId) return;
    try {
      const p = await apiGet<{ state: string; messages?: string[]; error?: string }>(
        `/api/runs/${encodeURIComponent(activeId)}`,
      );
      if (state.activeRunJobId !== activeId) return;
      if (p.messages?.length) {
        const last = p.messages[p.messages.length - 1] ?? '';
        const sumEl = byId('statusSummary');
        if (sumEl) sumEl.textContent = last.slice(0, 28);
      }
      if (p.state !== 'running') {
        resetActiveRunState();
        await mergeJobResultsIntoCanvas({
          jobId: activeId,
          isSingleShot,
          ...(targetNodeId ? { targetNodeId } : {}),
          originDocId,
          originCwd,
        });
        if (p.state === 'done') {
          toast(`执行完成: ${activeId}`);
        } else {
          updateHeaderStatus();
          toast(`执行结束 (${p.state}): ${p.error || ''}`);
        }
        return;
      }
    } catch {
      // retry on next tick
    }
    if (state.activeRunJobId === activeId) {
      state.runPollTimer = setTimeout(() => void pollOnce(), 1400);
    }
  };
  state.runPollTimer = setTimeout(() => void pollOnce(), 1400);
}

export async function runSingleShot(node: StudioNode): Promise<void> {
  if (!state.doc || state.activeRunJobId || state.runSubmitting) return;
  state.runSubmitting = true;
  try {
    const res = await apiPost<{ jobId: string; shotId: string }>('/api/jobs/run-shot', {
      canvas: state.doc,
      nodeId: node.id,
    });
    node.sourceJobId = res.jobId;
    startPollingRun({
      jobId: res.jobId,
      label: `单镜 ${res.shotId}`,
      isSingleShot: true,
      targetNodeId: node.id,
    });
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err));
  } finally {
    state.runSubmitting = false;
  }
}

async function resolveDirtyBeforeSwitch(): Promise<boolean> {
  if (!state.dirty) return true;
  const saved = await flushPendingSave();
  if (saved) return true;
  return window.confirm('当前画布有未保存的修改且自动保存失败，确定放弃修改并切换吗？');
}

async function loadInitialState(): Promise<void> {
  try {
    stopTimelinePlay();
    resetActiveRunState();
    const data = await apiGet<{
      cwd?: string;
      projectTrusted?: boolean;
      jobs?: StudioJobItem[];
      projects?: StudioProjectItem[];
      canvas: StudioCanvasDocument;
      canvasError?: string;
    }>('/api/state');
    if (typeof data.projectTrusted === 'boolean') {
      BOOT.projectTrusted = data.projectTrusted;
    }
    state.cwd = data.cwd || BOOT.cwd || '';
    state.jobs = data.jobs || [];
    state.projects = data.projects || [];
    state.doc = data.canvas;
    state.docInstanceId += 1;
    state.autosaveBlocked = Boolean(data.canvasError);
    state.undoStack = [];
    clearDirty();
    byId('btnUndo')?.classList.add('hidden');
    const wsBtn = byId('btnWorkspace');
    if (wsBtn) {
      wsBtn.textContent =
        state.cwd.split(/[\\/]/).filter(Boolean).pop() || BOOT.cwdName || 'pi-video-gen';
      wsBtn.title = `当前工作区: ${state.cwd}\n点击切换目录`;
    }
    setTheme(state.doc.theme || 'weave');
    renderJobSelector();
    renderNodes();
    if (state.viewMode === 'timeline') renderTimelineView();
    else {
      fitCanvas();
      renderWires();
    }
    if (data.canvasError) toast(data.canvasError);
  } catch (err) {
    toast(`加载工作流失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const btnWorkspace = byId('btnWorkspace');
if (btnWorkspace) {
  btnWorkspace.onclick = async () => {
    if (!window.__PI_STUDIO_SET_WORKSPACE__) {
      toast(`当前工作区: ${state.cwd}`);
      return;
    }
    const next = window.prompt('输入要打开的项目目录绝对路径：', state.cwd);
    if (!next || next.trim() === state.cwd) return;
    if (!(await resolveDirtyBeforeSwitch())) return;
    const prevSuspended = state.savesSuspended;
    state.savesSuspended = true;
    try {
      resetActiveRunState();
      const res = await window.__PI_STUDIO_SET_WORKSPACE__(next.trim());
      if (res.error) {
        state.savesSuspended = prevSuspended;
        toast(res.error);
        return;
      }
      if (typeof res.projectTrusted === 'boolean') BOOT.projectTrusted = res.projectTrusted;
      toast(`已切换工作区至 ${res.cwdName}`);
      await loadInitialState();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      state.savesSuspended = false;
    }
  };
}

const jobSelect = byId<HTMLSelectElement>('jobSelect');
if (jobSelect) {
  jobSelect.onchange = async () => {
    const jid = jobSelect.value;
    if (!(await resolveDirtyBeforeSwitch())) {
      jobSelect.value = state.doc?.jobId || '';
      return;
    }
    if (!jid) {
      await loadInitialState();
      return;
    }
    try {
      stopTimelinePlay();
      resetActiveRunState();
      const bundle = await apiGet<{ canvas: StudioCanvasDocument }>(
        `/api/jobs/${encodeURIComponent(jid)}`,
      );
      state.doc = bundle.canvas;
      state.docInstanceId += 1;
      state.selectedId = null;
      state.tlPlayheadSec = 0;
      state.tlActiveStageKey = '';
      state.undoStack = [];
      clearDirty();
      byId('btnUndo')?.classList.add('hidden');
      renderNodes();
      if (state.viewMode === 'timeline') renderTimelineView();
      else {
        fitCanvas();
        renderWires();
      }
      toast(`已加载任务 ${jid}`);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    }
  };
}

const btnUndo = byId('btnUndo');
if (btnUndo) btnUndo.onclick = performUndo;

const btnSave = byId('btnSaveCanvas');
if (btnSave) {
  btnSave.onclick = async () => {
    if (!state.doc) return;
    const rev = state.docRev;
    try {
      const res = await apiPost<{ path: string }>('/api/canvas/save', state.doc);
      state.autosaveBlocked = false;
      clearDirty(rev);
      toast(`已保存至 ${res.path}`);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    }
  };
}

const btnInspect = byId('btnInspectSpec');
if (btnInspect) {
  btnInspect.onclick = async () => {
    if (!state.doc) return;
    try {
      const res = await apiPost<{ spec: unknown; warnings?: string[] }>(
        '/api/canvas/compile',
        state.doc,
      );
      const specPre = byId('specPre');
      if (specPre) specPre.textContent = JSON.stringify(res.spec, null, 2);
      const warnEl = byId('specWarnings');
      if (warnEl) {
        if (res.warnings?.length) {
          warnEl.textContent = res.warnings.join(' · ');
          warnEl.classList.remove('hidden');
        } else {
          warnEl.classList.add('hidden');
        }
      }
      byId('specModal')?.classList.remove('hidden');
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    }
  };
}

const btnCloseSpec = byId('btnCloseSpec');
if (btnCloseSpec) btnCloseSpec.onclick = () => byId('specModal')?.classList.add('hidden');

const specModal = byId('specModal');
if (specModal) {
  specModal.onclick = (e) => {
    if ((e.target as HTMLElement | null)?.id === 'specModal') specModal.classList.add('hidden');
  };
}

const btnRunAll = byId('btnRunAll');
if (btnRunAll) {
  btnRunAll.onclick = async () => {
    if (!state.doc || state.activeRunJobId || state.runSubmitting) return;
    state.runSubmitting = true;
    try {
      const res = await apiPost<{ jobId: string }>('/api/jobs/run', state.doc);
      state.doc.jobId = res.jobId;
      startPollingRun({ jobId: res.jobId, label: '完整工作流', isSingleShot: false });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      state.runSubmitting = false;
    }
  };
}

const bindClick = (id: string, fn: () => void) => {
  const el = byId(id);
  if (el) el.onclick = fn;
};

bindClick('btnViewCanvas', () => setViewMode('canvas'));
bindClick('btnViewTimeline', () => setViewMode('timeline'));
bindClick('btnThemeToggle', () => {
  setTheme(state.doc?.theme === 'flora' ? 'weave' : 'flora');
  markDirty();
});
bindClick('tlSrcSeq', () => {
  state.tlSource = 'sequence';
  renderTimelineView();
});
bindClick('tlSrcHf', () => {
  state.tlSource = 'hyperframes';
  renderTimelineView();
});
bindClick('tlSrcRem', () => {
  state.tlSource = 'remotion';
  renderTimelineView();
});
bindClick('tlReload', () => renderTimelineStage(true));
bindClick('tlPrev', () => {
  const { segs } = getTimelineSegments();
  const idx = Math.max(
    0,
    segs.findIndex((s) => state.tlPlayheadSec >= s.start && state.tlPlayheadSec < s.end) - 1,
  );
  state.tlPlayheadSec = segs[idx]?.start || 0;
  if (segs[idx]) state.selectedId = segs[idx].node.id;
  renderTimelineView();
});
bindClick('tlNext', () => {
  const { segs } = getTimelineSegments();
  const cur = segs.findIndex((s) => state.tlPlayheadSec >= s.start && state.tlPlayheadSec < s.end);
  const next = segs[Math.min(segs.length - 1, cur + 1)];
  if (next) {
    state.tlPlayheadSec = next.start;
    state.selectedId = next.node.id;
  }
  renderTimelineView();
});
bindClick('tlPlay', () => {
  if (state.tlPlaying) {
    stopTimelinePlay();
    return;
  }
  state.tlPlaying = true;
  const playEl = byId('tlPlay');
  if (playEl) playEl.textContent = '⏸ 暂停';
  const v = byId<HTMLVideoElement>('tlStageVideoEl');
  if (v && state.tlSource === 'sequence') {
    v.play().catch(() => {});
  } else {
    const ifr = byId<HTMLIFrameElement>('tlStageIframeEl');
    ifr?.contentWindow?.postMessage({ type: 'pi-studio:play' }, '*');
    startFallbackTickForDraftShot();
  }
});

const tlRuler = byId('tlRuler');
if (tlRuler) {
  tlRuler.addEventListener('mousedown', (e) => {
    const { totalDur } = getTimelineSegments();
    let pendingX = e.clientX;
    const applySeek = () => {
      state.scrubRaf = 0;
      const r = tlRuler.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (pendingX - r.left) / Math.max(1, r.width)));
      state.tlPlayheadSec = Number((ratio * totalDur).toFixed(2));
      renderTimelineStage();
    };
    applySeek();
    const mv = (ev: MouseEvent) => {
      pendingX = ev.clientX;
      if (!state.scrubRaf) state.scrubRaf = requestAnimationFrame(applySeek);
    };
    const up = () => {
      window.removeEventListener('mousemove', mv);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', mv);
    window.addEventListener('mouseup', up);
  });
}

bindClick('btnFitAll', fitCanvas);
bindClick('btnZoomIn', () => {
  state.zoom = Math.min(1.5, state.zoom + 0.1);
  applyTransform();
});
bindClick('btnZoomOut', () => {
  state.zoom = Math.max(0.26, state.zoom - 0.1);
  applyTransform();
});
document.querySelectorAll<HTMLButtonElement>('.rail-spawn').forEach((b) => {
  b.onclick = () => {
    const kind = b.dataset.spawn as StudioNodeType | undefined;
    if (kind) spawnNode(kind);
  };
});

const vpEl = byId('viewport');
let isPan = false;
let sx0 = 0;
let sy0 = 0;
let px0 = 0;
let py0 = 0;

if (vpEl) {
  vpEl.addEventListener('mousedown', (e) => {
    const target = e.target as HTMLElement | null;
    if (
      target?.closest('.floating-glass') ||
      target?.closest('.node-wrap') ||
      target?.closest('#timelineView')
    ) {
      return;
    }
    isPan = true;
    sx0 = e.clientX;
    sy0 = e.clientY;
    px0 = state.panX;
    py0 = state.panY;
    const up = (ev: MouseEvent) => {
      window.removeEventListener('mouseup', up);
      if (Math.abs(ev.clientX - sx0) < 4 && Math.abs(ev.clientY - sy0) < 4 && state.selectedId) {
        selectNode(null);
      }
    };
    window.addEventListener('mouseup', up);
  });

  vpEl.addEventListener(
    'wheel',
    (e) => {
      if (state.viewMode !== 'canvas') return;
      e.preventDefault();
      const r = vpEl.getBoundingClientRect();
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      const wx = (mx - state.panX) / state.zoom;
      const wy = (my - state.panY) / state.zoom;
      state.zoom = Math.max(0.26, Math.min(1.5, state.zoom * (e.deltaY < 0 ? 1.08 : 0.92)));
      state.panX = mx - wx * state.zoom;
      state.panY = my - wy * state.zoom;
      applyTransform();
    },
    { passive: false },
  );
}

window.addEventListener('mousemove', (e) => {
  if (!isPan) return;
  state.panX = px0 + (e.clientX - sx0);
  state.panY = py0 + (e.clientY - sy0);
  applyTransform();
});
window.addEventListener('mouseup', () => {
  isPan = false;
});

window.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement | null)?.tagName?.toUpperCase() || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    performUndo();
  } else if ((e.key === 'Backspace' || e.key === 'Delete') && state.selectedId) {
    e.preventDefault();
    deleteNode(state.selectedId);
  } else if (e.key === 'Escape') {
    byId('specModal')?.classList.add('hidden');
    if (state.selectedId) selectNode(null);
  } else if (
    (e.key === 'f' || e.key === 'F') &&
    !e.metaKey &&
    !e.ctrlKey &&
    state.viewMode === 'canvas'
  ) {
    fitCanvas();
  }
});

window.addEventListener('resize', () => {
  if (state.viewMode === 'canvas') fitCanvas();
  else {
    const { totalDur } = getTimelineSegments();
    syncTimelinePlayheadUI(totalDur);
  }
});

window.addEventListener('pagehide', cleanupStudioTimers);

void loadInitialState();
