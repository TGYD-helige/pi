import { apiPost, mountCodePreviewIframe } from './api.js';
import { renderProjectOptions, spawnNode } from './canvas.js';
import { recoverAmbiguousNode, resumeShotJob, runSingleShot } from './main.js';
import {
  byId,
  esc,
  fmtTC,
  getNode,
  markDirty,
  mediaUrl,
  pushUndoSnapshot,
  releaseMediaElements,
  state,
  toast,
} from './state.js';
import type { StudioProjectItem, TimelineSegment } from './types.js';

export function getTimelineSegments(): { segs: TimelineSegment[]; totalDur: number } {
  const nodes = state.doc?.nodes || [];
  const vids = nodes.filter((n) => n.type === 'video').sort((a, b) => a.y - b.y || a.x - b.x);
  let cursor = 0;
  const segs: TimelineSegment[] = vids.map((v) => {
    const dur = Math.max(1, Number(v.durationSec) || 4);
    const start = cursor;
    cursor += dur;
    const imgEdge = (state.doc?.edges || []).find((e) => e.to === v.id && e.toPort === 'in-first');
    const imgNode = imgEdge ? getNode(imgEdge.from) : null;
    const firstFramePath = imgNode?.imagePath;
    return firstFramePath
      ? { node: v, start, end: cursor, dur, firstFramePath }
      : { node: v, start, end: cursor, dur };
  });
  return { segs, totalDur: Math.max(4, cursor) };
}

export function stopTimelinePlay(): void {
  state.tlPlaying = false;
  if (state.tlTimer !== null) {
    clearInterval(state.tlTimer);
    state.tlTimer = null;
  }
  const playBtn = byId('tlPlay');
  if (playBtn) playBtn.textContent = '▶ 播放';
  const v = byId<HTMLVideoElement>('tlStageVideoEl');
  if (v) v.pause();
  const ifr = byId<HTMLIFrameElement>('tlStageIframeEl');
  ifr?.contentWindow?.postMessage({ type: 'pi-studio:pause' }, '*');
}

export function syncTimelinePlayheadUI(totalDur: number): void {
  const ratio = Math.max(0, Math.min(1, state.tlPlayheadSec / Math.max(0.1, totalDur)));
  const lane = byId('tlLaneVideo');
  const ph = byId('tlPlayhead');
  if (lane && ph) ph.style.left = `${96 + ratio * lane.clientWidth}px`;
  const tc = byId('tlTimecode');
  if (tc) tc.textContent = `${fmtTC(state.tlPlayheadSec)} / ${fmtTC(totalDur)}`;
  const ifr = byId<HTMLIFrameElement>('tlStageIframeEl');
  ifr?.contentWindow?.postMessage({ type: 'pi-studio:seek', timeSec: state.tlPlayheadSec }, '*');
}

export function startFallbackTickForDraftShot(): void {
  if (state.tlTimer !== null) clearInterval(state.tlTimer);
  state.tlTimer = setInterval(() => {
    if (!state.tlPlaying) return;
    const { totalDur } = getTimelineSegments();
    state.tlPlayheadSec += 0.1;
    if (state.tlPlayheadSec >= totalDur) state.tlPlayheadSec = 0;
    if (state.tlSource === 'sequence') renderTimelineStage();
    else syncTimelinePlayheadUI(totalDur);
  }, 100);
}

export function renderTimelineStage(forceReload = false): void {
  const frame = byId('tlStageFrame');
  const hint = byId('tlStageHint');
  if (!frame || !hint) return;
  const { segs, totalDur } = getTimelineSegments();
  const selected = getNode(state.selectedId);
  const hfNode =
    selected?.type === 'hyperframes'
      ? selected
      : (state.doc?.nodes || []).find((n) => n.type === 'hyperframes');
  const remNode =
    selected?.type === 'remotion'
      ? selected
      : (state.doc?.nodes || []).find((n) => n.type === 'remotion');

  byId('tlSrcSeq')?.classList.toggle('active', state.tlSource === 'sequence');
  byId('tlSrcHf')?.classList.toggle('active', state.tlSource === 'hyperframes');
  byId('tlSrcRem')?.classList.toggle('active', state.tlSource === 'remotion');

  if (state.tlSource === 'hyperframes') {
    if (!hfNode?.projectDir) {
      state.tlActiveStageKey = 'hf-empty';
      hint.textContent = 'HyperFrames · 待选择工程';
      frame.innerHTML = `<div class="tile-code-placeholder"><div class="mono code-eyebrow">HYPERFRAMES 60FPS LIVE PREVIEW</div><div class="code-title">在右侧面板选择或填写 HyperFrames 工程</div><div class="mono code-dir">注入 window.videoGenAssets 后可在此 60fps 实时交互预览</div></div>`;
      return;
    }
    const key = `hf:${state.doc?.jobId || ''}:${hfNode.id}:${hfNode.projectDir}:${hfNode.entryPoint || 'index.html'}`;
    hint.textContent = `HyperFrames LIVE · ${hfNode.entryPoint || 'index.html'}`;
    if (forceReload || state.tlActiveStageKey !== key) {
      state.tlActiveStageKey = key;
      releaseMediaElements(frame);
      frame.innerHTML = `<iframe id="tlStageIframeEl" sandbox="allow-scripts" class="tl-stage-iframe"></iframe>`;
      const ifr = byId<HTMLIFrameElement>('tlStageIframeEl');
      if (ifr) void mountCodePreviewIframe(ifr, hfNode);
    }
    return;
  }

  if (state.tlSource === 'remotion') {
    if (!remNode || (!remNode.projectDir && !remNode.previewUrl)) {
      state.tlActiveStageKey = 'rem-empty';
      hint.textContent = 'Remotion · 待选择工程';
      frame.innerHTML = `<div class="tile-code-placeholder"><div class="mono code-eyebrow">REMOTION STUDIO LIVE PREVIEW</div><div class="code-title">在右侧面板选择 Remotion 工程或填写本地 Studio URL</div><div class="mono code-dir">支持实时素材桥接预览或内嵌 npx remotion studio</div></div>`;
      return;
    }
    const key = `rem:${state.doc?.jobId || ''}:${remNode.id}:${remNode.projectDir || ''}:${remNode.compositionId || ''}:${remNode.previewUrl || ''}`;
    hint.textContent = `Remotion LIVE · ${remNode.compositionId || 'Main'}`;
    if (forceReload || state.tlActiveStageKey !== key) {
      state.tlActiveStageKey = key;
      releaseMediaElements(frame);
      frame.innerHTML = `<iframe id="tlStageIframeEl" sandbox="allow-scripts" class="tl-stage-iframe"></iframe>`;
      const ifr = byId<HTMLIFrameElement>('tlStageIframeEl');
      if (ifr) void mountCodePreviewIframe(ifr, remNode);
    }
    return;
  }

  const segIdx = segs.findIndex(
    (s) => state.tlPlayheadSec >= s.start && state.tlPlayheadSec < s.end,
  );
  const activeSeg = segs[segIdx >= 0 ? segIdx : 0];
  if (!activeSeg) {
    const master = (state.doc?.nodes || []).find((n) => n.type === 'master');
    if (master?.finalVideoPath) {
      const key = `master:${master.finalVideoPath}`;
      hint.textContent = `成片预览 · ${state.doc?.title || 'final_video.mp4'}`;
      if (forceReload || state.tlActiveStageKey !== key) {
        state.tlActiveStageKey = key;
        releaseMediaElements(frame);
        frame.innerHTML = `<video id="tlStageVideoEl" src="${mediaUrl(master.finalVideoPath)}" playsinline controls class="tl-stage-video"></video><div class="tl-stage-overlay mono">MASTER CUT · FINAL_VIDEO.MP4</div>`;
      }
      syncTimelinePlayheadUI(totalDur);
      return;
    }
    state.tlActiveStageKey = 'seq-empty';
    hint.textContent = '暂无视频镜头';
    frame.innerHTML = `<div class="tile-code-placeholder"><div class="code-title">当前工作流暂无视频镜头</div></div>`;
    return;
  }
  const vNode = activeSeg.node;
  const offsetInShot = Math.max(0, state.tlPlayheadSec - activeSeg.start);
  hint.textContent = `${vNode.category} · ${fmtTC(offsetInShot)} / ${activeSeg.dur.toFixed(1)}s`;

  if (vNode.videoPath) {
    const key = `vid:${vNode.id}:${vNode.videoPath}`;
    if (forceReload || state.tlActiveStageKey !== key) {
      state.tlActiveStageKey = key;
      if (state.tlTimer !== null) {
        clearInterval(state.tlTimer);
        state.tlTimer = null;
      }
      releaseMediaElements(frame);
      frame.innerHTML = `<video id="tlStageVideoEl" src="${mediaUrl(vNode.videoPath)}" playsinline controls class="tl-stage-video"></video><div class="tl-stage-overlay mono">${esc(vNode.category)} · ${esc((vNode.status || 'done').toUpperCase())}</div>`;
      const vEl = byId<HTMLVideoElement>('tlStageVideoEl');
      if (vEl) {
        vEl.onplay = () => {
          state.tlPlaying = true;
          const btn = byId('tlPlay');
          if (btn) btn.textContent = '⏸ 暂停';
        };
        vEl.onpause = () => {
          if (!vEl.ended) {
            state.tlPlaying = false;
            const btn = byId('tlPlay');
            if (btn) btn.textContent = '▶ 播放';
          }
        };
        vEl.ontimeupdate = () => {
          if (!state.tlPlaying) return;
          const live = getTimelineSegments();
          const curSeg = live.segs.find((s) => s.node.id === vNode.id);
          if (!curSeg) return;
          state.tlPlayheadSec = curSeg.start + vEl.currentTime;
          syncTimelinePlayheadUI(live.totalDur);
        };
        vEl.onended = () => {
          if (!state.tlPlaying) return;
          const live = getTimelineSegments();
          const curIdx = live.segs.findIndex((s) => s.node.id === vNode.id);
          const nextSeg = live.segs[(curIdx >= 0 ? curIdx : 0) + 1];
          state.tlPlayheadSec = nextSeg ? nextSeg.start : 0;
          if (nextSeg) state.selectedId = nextSeg.node.id;
          renderTimelineView();
        };
        vEl.onloadedmetadata = () => {
          if (offsetInShot > 0.1 && offsetInShot < vEl.duration) vEl.currentTime = offsetInShot;
          if (state.tlPlaying) vEl.play().catch(() => {});
        };
      }
    } else {
      const vEl = byId<HTMLVideoElement>('tlStageVideoEl');
      if (vEl && Number.isFinite(vEl.duration) && Math.abs(vEl.currentTime - offsetInShot) > 0.35) {
        vEl.currentTime = Math.min(vEl.duration, offsetInShot);
      }
      if (vEl && state.tlPlaying && vEl.paused) {
        vEl.play().catch(() => {});
      }
    }
  } else if (activeSeg.firstFramePath) {
    const key = `img:${vNode.id}:${activeSeg.firstFramePath}`;
    if (forceReload || state.tlActiveStageKey !== key) {
      state.tlActiveStageKey = key;
      releaseMediaElements(frame);
      frame.innerHTML = `<img src="${mediaUrl(activeSeg.firstFramePath)}" class="tl-stage-img" alt="" /><div class="tl-stage-overlay"><span class="mono">${esc(vNode.category)} · ${esc((vNode.status || 'pending').toUpperCase())}</span>（首帧预览，点右侧「生成此镜」可立即渲染）</div>`;
      if (state.tlPlaying) startFallbackTickForDraftShot();
    }
  } else {
    const key = `draft:${vNode.id}`;
    if (forceReload || state.tlActiveStageKey !== key) {
      state.tlActiveStageKey = key;
      frame.innerHTML = `<div class="tile-code-placeholder"><div class="mono code-eyebrow">${esc(vNode.category)} · ${esc((vNode.status || 'draft').toUpperCase())}</div><div class="code-title">${esc(vNode.prompt?.visuals || '待生成镜头')}</div><div class="code-dir">${esc(vNode.prompt?.action || '')}</div></div>`;
      if (state.tlPlaying) startFallbackTickForDraftShot();
    }
  }
  syncTimelinePlayheadUI(totalDur);
}

export function renderTimelineInspector(): void {
  const box = byId('tlInspector');
  if (!box) return;
  const { segs } = getTimelineSegments();
  let target = getNode(state.selectedId);

  if (state.tlSource === 'hyperframes') {
    target =
      target?.type === 'hyperframes'
        ? target
        : (state.doc?.nodes || []).find((n) => n.type === 'hyperframes') || null;
    if (!target) {
      box.innerHTML = `
        <div class="node-eyebrow">HYPERFRAMES PREVIEW</div>
        <div class="tl-meta-box">当前画布还没有 HyperFrames 节点。点击下方一键添加（会自动匹配工作区内发现的 HyperFrames 工程）。</div>
        <button id="tlAddHf" type="button" class="btn btn-cta-sm">+ 添加 HyperFrames 节点</button>
      `;
      const addBtn = byId('tlAddHf');
      if (addBtn) {
        addBtn.onclick = () => {
          spawnNode('hyperframes');
          renderTimelineView();
        };
      }
      return;
    }
  } else if (state.tlSource === 'remotion') {
    target =
      target?.type === 'remotion'
        ? target
        : (state.doc?.nodes || []).find((n) => n.type === 'remotion') || null;
    if (!target) {
      box.innerHTML = `
        <div class="node-eyebrow">REMOTION PREVIEW</div>
        <div class="tl-meta-box">当前画布还没有 Remotion 节点。点击下方一键添加（会自动匹配工作区内发现的 Remotion 工程）。</div>
        <button id="tlAddRem" type="button" class="btn btn-cta-sm">+ 添加 Remotion 节点</button>
      `;
      const addBtn = byId('tlAddRem');
      if (addBtn) {
        addBtn.onclick = () => {
          spawnNode('remotion');
          renderTimelineView();
        };
      }
      return;
    }
  } else if (!target) {
    target = segs[0]?.node || null;
  }

  if (!target) {
    box.innerHTML = `<div class="node-eyebrow">INSPECTOR</div><div class="tl-meta-box">点击时间线上的任意片段查看或编辑属性。</div>`;
    return;
  }

  if (target.type === 'hyperframes' || target.type === 'remotion') {
    const isRem = target.type === 'remotion';
    const matching = state.projects.filter((p) => p.kind === target.type);
    box.innerHTML = `
      <div class="node-eyebrow">${isRem ? 'REMOTION PREVIEW' : 'HYPERFRAMES PREVIEW'}</div>
      ${
        matching.length
          ? `<div class="tl-field"><label>选择本地工程</label><select id="tliProjPick">${renderProjectOptions(target.type, target.projectDir || '')}</select></div>`
          : `<div class="tl-meta-box">当前工作区暂未检测到 ${isRem ? 'Remotion' : 'HyperFrames'} 工程。</div>`
      }
      ${
        !isRem
          ? `<button id="tliInitHf" type="button" class="btn btn-cta-sm">一键生成 HyperFrames 实时模板</button>`
          : ''
      }
      <details class="tl-details">
        <summary>高级：手动指定工程目录 ▾</summary>
        <div class="tl-details-body">
          <div class="tl-field"><label>projectDir</label><input id="tliProjDir" type="text" value="${esc(target.projectDir || '')}" placeholder="工作区内目录" /></div>
          ${
            isRem
              ? `<div class="tl-field"><label>compositionId</label><input id="tliCompId" type="text" value="${esc(target.compositionId || 'Main')}" /></div>
               <div class="tl-field"><label>本地 Remotion Studio URL</label><input id="tliPrevUrl" type="text" value="${esc(target.previewUrl || '')}" placeholder="http://127.0.0.1:3000" /></div>`
              : `<div class="tl-field"><label>entryPoint</label><input id="tliEntry" type="text" value="${esc(target.entryPoint || 'index.html')}" /></div>`
          }
          <button id="tliApply" type="button" class="btn btn-ghost">应用路径并刷新</button>
        </div>
      </details>
    `;
    const activeTarget = target;
    const pick = byId<HTMLSelectElement>('tliProjPick');
    if (pick) {
      pick.onchange = () => {
        if (!pick.value) return;
        pushUndoSnapshot();
        activeTarget.projectDir = pick.value;
        const inp = byId<HTMLInputElement>('tliProjDir');
        if (inp) inp.value = pick.value;
        markDirty();
        renderTimelineStage(true);
        toast('已切换工程并刷新实时预览');
      };
    }
    const initBtn = byId('tliInitHf');
    if (initBtn) {
      initBtn.onclick = async () => {
        try {
          const res = await apiPost<{ project: StudioProjectItem }>('/api/projects/init', {
            title: state.doc?.title || 'Pi Video Studio',
          });
          pushUndoSnapshot();
          activeTarget.projectDir = res.project.projectDir;
          activeTarget.entryPoint = res.project.entryPoint || 'index.html';
          if (!state.projects.some((p) => p.projectDir === res.project.projectDir)) {
            state.projects.unshift(res.project);
          }
          state.livePreviewIds.add(activeTarget.id);
          markDirty();
          renderTimelineView();
          toast('已生成 HyperFrames 实时模板并挂载预览');
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err));
        }
      };
    }
    const applyBtn = byId('tliApply');
    if (applyBtn) {
      applyBtn.onclick = () => {
        pushUndoSnapshot();
        const dirIn = byId<HTMLInputElement>('tliProjDir');
        activeTarget.projectDir = dirIn?.value.trim() || undefined;
        if (isRem) {
          const compIn = byId<HTMLInputElement>('tliCompId');
          const prevIn = byId<HTMLInputElement>('tliPrevUrl');
          activeTarget.compositionId = compIn?.value.trim() || 'Main';
          activeTarget.previewUrl = prevIn?.value.trim() || undefined;
        } else {
          const entryIn = byId<HTMLInputElement>('tliEntry');
          activeTarget.entryPoint = entryIn?.value.trim() || 'index.html';
        }
        markDirty();
        renderTimelineStage(true);
        toast('已更新并刷新实时预览');
      };
    }
    return;
  }

  const activeTarget = target;
  if (activeTarget.type === 'audio') {
    box.innerHTML = `
      <div class="node-eyebrow">${esc(activeTarget.category)} · AUDIO TRACK</div>
      <div class="tl-field"><label>音频文件路径 (audioPath)</label><input id="tliAudPath" type="text" value="${esc(activeTarget.audioPath || '')}" placeholder="工作区内 mp3/wav 或留空用 TTS" /></div>
      <div class="tl-field"><label>旁白文案 (ttsLine)</label><input id="tliTtsLine" type="text" value="${esc(activeTarget.ttsLine || '')}" /></div>
    `;
    const audIn = byId<HTMLInputElement>('tliAudPath');
    if (audIn) {
      audIn.onchange = () => {
        pushUndoSnapshot();
        activeTarget.audioPath = audIn.value.trim() || undefined;
        markDirty();
        renderTimelineView();
      };
    }
    const ttsIn = byId<HTMLInputElement>('tliTtsLine');
    if (ttsIn) {
      ttsIn.onchange = () => {
        pushUndoSnapshot();
        activeTarget.ttsLine = ttsIn.value;
        markDirty();
      };
    }
    return;
  }

  if (activeTarget.type !== 'video') {
    box.innerHTML = `<div class="node-eyebrow">${esc(activeTarget.category)}</div><div class="tl-meta-box">请在工作流画布中编辑此节点属性。</div>`;
    return;
  }

  box.innerHTML = `
    <div class="node-eyebrow">${esc(activeTarget.category)} · ${esc((activeTarget.status || 'draft').toUpperCase())}</div>
    <div class="tl-field"><label>画面与运镜 (visuals)</label><input id="tliVis" type="text" value="${esc(activeTarget.prompt?.visuals || '')}" /></div>
    <div class="tl-field"><label>动作变化 (action)</label><input id="tliAct" type="text" value="${esc(activeTarget.prompt?.action || '')}" /></div>
    <div class="tl-field"><label>时长 (durationSec)</label><input id="tliDur" type="number" min="2" max="30" value="${Number(activeTarget.durationSec) || 4}" /></div>
    <div class="tl-btn-row">
      ${
        activeTarget.resumePending
          ? `<button id="tliResume" type="button" class="btn btn-amber">恢复运行</button>`
          : activeTarget.status === 'ambiguous'
            ? `<button id="tliRecover" type="button" class="btn btn-amber">接管 / 重置</button>`
            : `<button id="tliRunShot" type="button" class="btn btn-cta-sm">${activeTarget.videoPath ? '重跑此镜' : '生成此镜'}</button>`
      }
    </div>
    ${activeTarget.videoPath ? `<div class="tl-meta-box mono">${esc(activeTarget.videoPath)}</div>` : ''}
  `;
  const visIn = byId<HTMLInputElement>('tliVis');
  if (visIn) {
    visIn.onchange = () => {
      pushUndoSnapshot();
      activeTarget.prompt = { ...(activeTarget.prompt || { action: '' }), visuals: visIn.value };
      markDirty();
    };
  }
  const actIn = byId<HTMLInputElement>('tliAct');
  if (actIn) {
    actIn.onchange = () => {
      pushUndoSnapshot();
      activeTarget.prompt = { ...(activeTarget.prompt || { visuals: '' }), action: actIn.value };
      markDirty();
    };
  }
  const durIn = byId<HTMLInputElement>('tliDur');
  if (durIn) {
    durIn.onchange = () => {
      pushUndoSnapshot();
      activeTarget.durationSec = Math.max(2, Math.min(30, Math.round(Number(durIn.value) || 4)));
      durIn.value = String(activeTarget.durationSec);
      markDirty();
      renderTimelineView();
    };
  }
  const resBtn = byId('tliResume');
  if (resBtn) resBtn.onclick = () => void resumeShotJob(activeTarget);
  const rec = byId('tliRecover');
  if (rec) rec.onclick = () => void recoverAmbiguousNode(activeTarget);
  const rs = byId('tliRunShot');
  if (rs) rs.onclick = () => void runSingleShot(activeTarget);
}

export function renderTimelineView(): void {
  if (!state.doc) return;
  const { segs, totalDur } = getTimelineSegments();

  const ruler = byId('tlRuler');
  if (ruler) {
    const step = Math.max(1, Math.ceil(totalDur / 20));
    let rulerHtml = '';
    for (let t = 0; t <= totalDur; t += step) {
      rulerHtml += `<div class="tl-tick mono" data-tick-t="${t}">${t}s</div>`;
    }
    ruler.innerHTML = rulerHtml;
    ruler.querySelectorAll<HTMLElement>('.tl-tick').forEach((el) => {
      el.style.left = `${(Number(el.dataset.tickT) / totalDur) * 100}%`;
    });
  }

  const laneV = byId('tlLaneVideo');
  if (laneV) {
    laneV.innerHTML = segs
      .map((s) => {
        const st = s.node.status || 'draft';
        const dotCls =
          st === 'done' || st === 'local'
            ? 'tl-dot-done'
            : st === 'ambiguous'
              ? 'tl-dot-ambiguous'
              : st === 'submitted'
                ? 'tl-dot-submitted'
                : '';
        const sel = state.selectedId === s.node.id ? 'selected' : '';
        const thumbHtml = s.firstFramePath
          ? `<img class="tl-clip-thumb" src="${mediaUrl(s.firstFramePath)}" alt="" />`
          : '';
        return `<button type="button" class="tl-clip ${sel}" title="${esc(s.node.category)} · ${s.dur}s" data-tl-node="${esc(s.node.id)}" data-tl-start="${s.start}" data-tl-dur="${s.dur}">${thumbHtml}<span class="tl-clip-fg"><span class="tl-dot ${dotCls}"></span><span class="tl-clip-name mono">${s.dur}s</span></span></button>`;
      })
      .join('');
    laneV.querySelectorAll<HTMLElement>('.tl-clip').forEach((el) => {
      const st = Number(el.dataset.tlStart);
      const du = Number(el.dataset.tlDur);
      el.style.left = `${(st / totalDur) * 100}%`;
      el.style.width = `calc(${(du / totalDur) * 100}% - 4px)`;
      el.onclick = () => {
        state.selectedId = el.dataset.tlNode || null;
        state.tlSource = 'sequence';
        state.tlPlayheadSec = st;
        renderTimelineView();
      };
    });
  }

  const laneFx = byId('tlLaneFx');
  if (laneFx) {
    const fxNodes = state.doc.nodes.filter(
      (n) => n.type === 'hyperframes' || n.type === 'remotion',
    );
    laneFx.innerHTML = fxNodes.length
      ? fxNodes
          .map(
            (n) =>
              `<button type="button" class="tl-clip tl-clip-fx ${state.selectedId === n.id ? 'selected' : ''}" data-fx-id="${esc(n.id)}" data-fx-type="${esc(n.type)}"><span class="tl-clip-fg"><span class="tl-clip-name mono">${esc(n.type === 'remotion' ? 'REMOTION' : 'HYPERFRAMES')} · ${esc(n.compositionId || n.entryPoint || 'LIVE')}</span></span></button>`,
          )
          .join('')
      : `<button type="button" id="tlQuickAddFx" class="tl-clip tl-clip-fx"><span class="tl-clip-fg"><span class="tl-clip-name mono">+ 点击添加 HyperFrames 实时动效轨</span></span></button>`;
    const fxEls = [...laneFx.querySelectorAll<HTMLElement>('.tl-clip')];
    const fxCount = Math.max(1, fxEls.length);
    fxEls.forEach((el, idx) => {
      el.style.left = `${(idx * 100) / fxCount}%`;
      el.style.width = `calc(${100 / fxCount}% - 4px)`;
      if (el.id === 'tlQuickAddFx') {
        el.onclick = () => {
          spawnNode('hyperframes');
          state.tlSource = 'hyperframes';
          renderTimelineView();
        };
      } else {
        el.onclick = () => {
          state.selectedId = el.dataset.fxId || null;
          state.tlSource = el.dataset.fxType === 'remotion' ? 'remotion' : 'hyperframes';
          renderTimelineView();
        };
      }
    });
  }

  const laneA = byId('tlLaneAudio');
  if (laneA) {
    const audNodes = state.doc.nodes.filter((n) => n.type === 'audio');
    laneA.innerHTML = audNodes
      .map(
        (n) =>
          `<button type="button" class="tl-clip tl-clip-aud ${state.selectedId === n.id ? 'selected' : ''}" data-aud-id="${esc(n.id)}"><span class="tl-clip-fg"><span class="tl-clip-name mono">${esc(n.category)} · ${esc(n.audioPath || n.ttsLine || 'AUDIO')}</span></span></button>`,
      )
      .join('');
    const audEls = [...laneA.querySelectorAll<HTMLElement>('.tl-clip')];
    const audCount = Math.max(1, audEls.length);
    audEls.forEach((el, idx) => {
      el.style.left = `${(idx * 100) / audCount}%`;
      el.style.width = `calc(${100 / audCount}% - 4px)`;
      el.onclick = () => {
        state.selectedId = el.dataset.audId || null;
        renderTimelineInspector();
      };
    });
  }

  renderTimelineStage();
  renderTimelineInspector();
  syncTimelinePlayheadUI(totalDur);
}
