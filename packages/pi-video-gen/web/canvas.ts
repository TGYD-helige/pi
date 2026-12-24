import { mountCodePreviewIframe } from './api.js';
import { recoverAmbiguousNode, resumeShotJob, runSingleShot, updateHeaderStatus } from './main.js';
import {
  BOOT,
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
import type { StudioNode, StudioNodeType } from './types.js';

export function portXY(node: StudioNode, portId: string, isOut: boolean): { x: number; y: number } {
  const arr = isOut ? node.outputs || [] : node.inputs || [];
  const p = arr.find((x) => x.id === portId) || arr[0] || { y: node.h / 2 };
  return { x: isOut ? node.x + node.w : node.x, y: node.y + p.y };
}

export function isPortConnected(nodeId: string, portId: string, isOut: boolean): boolean {
  return (state.doc?.edges || []).some((e) =>
    isOut ? e.from === nodeId && e.fromPort === portId : e.to === nodeId && e.toPort === portId,
  );
}

export function syncWorldSize(): void {
  const nodes = state.doc?.nodes || [];
  const maxX = Math.max(2400, ...nodes.map((n) => n.x + n.w + 240));
  const maxY = Math.max(1600, ...nodes.map((n) => n.y + n.h + 240));
  const world = byId('world');
  const svg = document.getElementById('wiresLayer');
  if (world) {
    world.style.width = `${maxX}px`;
    world.style.height = `${maxY}px`;
  }
  if (svg) {
    svg.setAttribute('width', String(maxX));
    svg.setAttribute('height', String(maxY));
  }
}

export function applyTransform(): void {
  const world = byId('world');
  if (world)
    world.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
  const zp = byId('zoomPct');
  if (zp) zp.textContent = `${Math.round(state.zoom * 100)}%`;
}

export function fitCanvas(): void {
  const nodes = state.doc?.nodes || [];
  const vpEl = byId('viewport');
  if (!nodes.length || !vpEl) return;
  syncWorldSize();
  const vp = vpEl.getBoundingClientRect();
  const leftPad = 78;
  const rightPad = 36;
  const topPad = 76;
  const botPad = 74;
  const availW = Math.max(240, vp.width - leftPad - rightPad);
  const availH = Math.max(240, vp.height - topPad - botPad);
  const minX = Math.min(...nodes.map((n) => n.x));
  const minY = Math.min(...nodes.map((n) => n.y));
  const maxX = Math.max(...nodes.map((n) => n.x + n.w));
  const maxY = Math.max(...nodes.map((n) => n.y + n.h));
  const worldW = Math.max(480, maxX - minX + 40);
  const worldH = Math.max(320, maxY - minY + 40);
  state.zoom = Math.max(
    0.26,
    Math.min(1.05, Number(Math.min(availW / worldW, availH / worldH).toFixed(2))),
  );
  state.panX = Math.round(leftPad + (availW - worldW * state.zoom) / 2 - minX * state.zoom);
  state.panY = Math.round(topPad + (availH - worldH * state.zoom) / 2 - minY * state.zoom);
  applyTransform();
}

/** Non-destructive selection: updates classes, wires, and dock without rebuilding video/iframe DOM. */
export function selectNode(id: string | null): void {
  state.selectedId = id;
  document.querySelectorAll<HTMLElement>('#nodesContainer .node-wrap').forEach((el) => {
    el.classList.toggle('selected', el.dataset.node === id);
  });
  renderWires();
  renderBottomDock();
}

export function scheduleRenderWires(): void {
  if (state.wiresRaf) return;
  state.wiresRaf = requestAnimationFrame(() => {
    state.wiresRaf = 0;
    renderWires();
  });
}

export function renderWires(): void {
  const svg = document.getElementById('wiresLayer');
  if (!svg || !state.doc) {
    if (svg) svg.innerHTML = '';
    return;
  }
  const nodeMap = new Map(state.doc.nodes.map((n) => [n.id, n]));
  let out = '';
  for (const e of state.doc.edges) {
    const a = nodeMap.get(e.from);
    const b = nodeMap.get(e.to);
    if (!a || !b) continue;
    const p1 = portXY(a, e.fromPort, true);
    const p2 = portXY(b, e.toPort, false);
    const dx = Math.max(60, Math.abs(p2.x - p1.x) * 0.46);
    const active = state.selectedId === e.from || state.selectedId === e.to;
    const flowing = Boolean(state.activeRunJobId);
    const stroke = active || flowing ? 'var(--wire-active)' : 'var(--wire-idle)';
    const w = active || flowing ? 1.75 : 1.15;
    out += `<path d="M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y}, ${p2.x - dx} ${p2.y}, ${p2.x} ${p2.y}" fill="none" stroke="${stroke}" stroke-width="${w}" class="${flowing ? 'cable-flowing' : ''}" />`;
  }
  if (state.dragCable) {
    const c = state.dragCable;
    const dx = Math.max(54, Math.abs(c.x2 - c.x1) * 0.45);
    out += `<path d="M ${c.x1} ${c.y1} C ${c.x1 + dx} ${c.y1}, ${c.x2 - dx} ${c.y2}, ${c.x2} ${c.y2}" fill="none" stroke="var(--wire-active)" stroke-width="1.6" stroke-dasharray="5 4" />`;
  }
  svg.innerHTML = out;
}

function renderTileContent(n: StudioNode): string {
  if (n.type === 'prompt') {
    return `
      <div class="media-tile tile-prompt">
        <div>
          <div class="prompt-title">${esc(n.heading || '脚本分镜')}</div>
          <p class="prompt-copy">${esc(n.copy || '')}</p>
        </div>
        <div class="prompt-tags">
          ${(n.tags || []).map((t) => `<span class="mono prompt-tag">${esc(t)}</span>`).join('')}
        </div>
      </div>
    `;
  }

  if (n.type === 'image') {
    return `
      <div class="media-tile tile-image">
        ${
          n.imagePath
            ? `<img data-media-path="${esc(n.imagePath)}" src="${mediaUrl(n.imagePath)}" draggable="false" class="tile-img-el" alt="" />`
            : `<div class="tile-img-empty">选中节点在底部填入工作区内图片路径<div class="mono tile-img-hint">e.g. .pi/images/hero.png</div></div>`
        }
      </div>
    `;
  }

  if (n.type === 'audio') {
    const hasAudio = Boolean(n.audioPath);
    const cur = state.simTimes.get(n.id) || 0;
    const playing = state.simPlaying.has(n.id);
    return `
      <div class="media-tile tile-audio">
        ${hasAudio ? `<audio id="aud-${esc(n.id)}" data-media-path="${esc(n.audioPath)}" src="${mediaUrl(n.audioPath)}" preload="metadata"></audio>` : ''}
        <button data-play="${esc(n.id)}" type="button" class="play-trigger t-btn active aud-play-btn">
          ${
            playing
              ? '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/></svg>'
              : '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" class="play-svg"><path d="M8 5v14l11-7z"/></svg>'
          }
        </button>
        <div data-scrub="${esc(n.id)}" class="scrub-bar aud-scrub">
          <div class="scrub-track aud-track">
            <div id="bar-${esc(n.id)}" class="scrub-fill aud-fill"></div>
          </div>
        </div>
        <span id="tc-${esc(n.id)}" class="mono aud-tc">${fmtTC(cur)}</span>
      </div>
    `;
  }

  if (n.type === 'hyperframes' || n.type === 'remotion') {
    const isLive =
      state.livePreviewIds.has(n.id) && (Boolean(n.projectDir) || Boolean(n.previewUrl));
    const cur = state.simTimes.get(n.id) || 0;
    const dur = n.durationSec || 4;
    const playing = state.simPlaying.has(n.id);
    return `
      <div class="media-tile">
        ${
          isLive
            ? `<iframe id="iframe-${esc(n.id)}" data-preview-node="${esc(n.id)}" sandbox="allow-scripts" class="live-iframe"></iframe>`
            : `<div class="tile-code-placeholder">
              <div class="mono code-eyebrow">${n.type === 'remotion' ? 'REMOTION COMPOSITION' : 'HYPERFRAMES 60FPS HTML'}</div>
              <div class="code-title">${esc(n.compositionId || n.entryPoint || 'index.html')}</div>
              <div class="mono code-dir">${esc(n.projectDir || '选中此节点在底部选择工程目录开启实时预览')}</div>
            </div>`
        }
        <button data-live="${esc(n.id)}" type="button" class="live-toggle status-badge ${isLive ? 'badge-live' : 'badge-subtle'}">
          ${isLive ? '● LIVE 实时中' : '开启实时预览'}
        </button>
        <div class="transport-bar">
          <button data-play="${esc(n.id)}" type="button" class="play-trigger t-btn">
            ${
              playing
                ? '<svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/></svg>'
                : '<svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor" class="play-svg"><path d="M8 5v14l11-7z"/></svg>'
            }
          </button>
          <span id="tc-${esc(n.id)}" class="mono tc-label">${fmtTC(cur)}</span>
          <div data-scrub="${esc(n.id)}" class="scrub-bar"><div class="scrub-track"><div id="bar-${esc(n.id)}" class="scrub-fill"></div></div></div>
          <span class="mono dur-label">${dur.toFixed(1)}s</span>
        </div>
      </div>
    `;
  }

  const isMaster = n.type === 'master';
  const srcPath = isMaster ? n.finalVideoPath : n.videoPath;
  const imgEdge = !isMaster
    ? (state.doc?.edges || []).find((e) => e.to === n.id && e.toPort === 'in-first')
    : null;
  const posterPath = imgEdge ? getNode(imgEdge.from)?.imagePath : undefined;
  const soundOn = state.soundNodeId === n.id;
  const dur = n.durationSec || (isMaster ? 12 : 4);
  const badge =
    n.status === 'ambiguous'
      ? `<button data-recover="${esc(n.id)}" type="button" class="recover-trigger status-badge badge-ambiguous">超时待核验 · 点击接管/重置</button>`
      : n.status === 'failed'
        ? `<span class="status-badge badge-failed">失败</span>`
        : '';
  const pinsHtml = isMaster
    ? (n.pins || [])
        .map(
          (p, idx) =>
            `<div class="pin-dot" data-pin-idx="${idx}" title="${esc(p.author)}: ${esc(p.note)}">${esc(p.num)}</div>`,
        )
        .join('')
    : '';

  return `
    <div data-vid-box="${esc(n.id)}" class="media-tile ${isMaster ? 'tile-master' : ''}">
      ${
        srcPath
          ? `<video id="vid-${esc(n.id)}" src="${mediaUrl(srcPath)}" ${posterPath ? `poster="${mediaUrl(posterPath)}"` : ''} preload="none" playsinline loop ${soundOn ? '' : 'muted'} class="tile-video-el"></video>`
          : `<div class="tile-video-empty">
            <div class="mono vid-empty-tag">${isMaster ? '等待编译导出成片' : esc((n.status || 'draft').toUpperCase())}</div>
            <div class="vid-empty-copy">${esc(n.prompt?.visuals || n.prompt?.action || (isMaster ? '运行工作流后此处自动加载成片 MP4，点击画面可落审片标点。' : '点击选中此镜头编辑提示词或重跑此镜。'))}</div>
          </div>`
      }
      ${badge}
      ${pinsHtml}
      <div class="transport-bar">
        <button data-play="${esc(n.id)}" type="button" class="play-trigger t-btn">
          <svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor" class="play-svg"><path d="M8 5v14l11-7z"/></svg>
        </button>
        <span id="tc-${esc(n.id)}" class="mono tc-label">00:00.0</span>
        <div data-scrub="${esc(n.id)}" class="scrub-bar"><div class="scrub-track"><div id="bar-${esc(n.id)}" class="scrub-fill"></div></div></div>
        <span class="mono dur-label">${dur.toFixed(1)}s</span>
        <button data-sound="${esc(n.id)}" type="button" title="独立开启 / 静音此节点声音" class="sound-trigger t-btn ${soundOn ? 'active' : ''}">
          ${
            soundOn
              ? '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>'
              : '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="m22 9-6 6M16 9l6 6"/></svg>'
          }
        </button>
      </div>
    </div>
  `;
}

function applyDynamicNodeStyles(): void {
  if (!state.doc) return;
  for (const n of state.doc.nodes) {
    const wrap = byId(`node-${n.id}`);
    if (!wrap) continue;
    wrap.style.left = `${n.x}px`;
    wrap.style.top = `${n.y}px`;
    wrap.style.width = `${n.w}px`;
    wrap.style.height = `${n.h}px`;

    for (const p of n.inputs || []) {
      const el = wrap.querySelector<HTMLElement>(`[data-in="${CSS.escape(`${n.id}:${p.id}`)}"]`);
      if (el) el.style.top = `${p.y - 6}px`;
    }
    for (const p of n.outputs || []) {
      const el = wrap.querySelector<HTMLElement>(`[data-out="${CSS.escape(`${n.id}:${p.id}`)}"]`);
      if (el) el.style.top = `${p.y - 6}px`;
    }
    if (n.type === 'master' && n.pins?.length) {
      n.pins.forEach((pin, idx) => {
        const el = wrap.querySelector<HTMLElement>(`[data-pin-idx="${idx}"]`);
        if (el) {
          el.style.left = `${pin.x}%`;
          el.style.top = `${pin.y}%`;
        }
      });
    }
    const cur = state.simTimes.get(n.id) || 0;
    const dur = n.durationSec || 4;
    const bar = byId(`bar-${n.id}`);
    if (bar && cur > 0) bar.style.width = `${Math.min(100, (cur / dur) * 100)}%`;
  }
}

export function renderNodes(): void {
  const box = byId('nodesContainer');
  if (!box || !state.doc) {
    if (box) {
      releaseMediaElements(box);
      box.innerHTML = '';
    }
    return;
  }

  releaseMediaElements(box);
  box.innerHTML = state.doc.nodes
    .map((n) => {
      const sel = state.selectedId === n.id;
      const sockets = [
        ...(n.inputs || []).map(
          (p) =>
            `<div data-in="${esc(`${n.id}:${p.id}`)}" class="port-in"><span class="bullseye-socket ${isPortConnected(n.id, p.id, false) ? 'connected' : ''}"></span></div>`,
        ),
        ...(n.outputs || []).map(
          (p) =>
            `<div data-out="${esc(`${n.id}:${p.id}`)}" class="port-out"><span class="bullseye-socket ${isPortConnected(n.id, p.id, true) ? 'connected' : ''}"></span></div>`,
        ),
      ].join('');

      return `
        <div id="node-${esc(n.id)}" data-node="${esc(n.id)}" class="node-wrap ${sel ? 'selected' : ''}">
          <div class="node-eyebrow-row">
            <span class="node-eyebrow node-eyebrow-strong">${esc(n.category)}</span>
            <span class="node-eyebrow mono node-eyebrow-meta">${esc(n.meta)}</span>
          </div>
          ${renderTileContent(n)}
          ${sockets}
        </div>
      `;
    })
    .join('');

  syncWorldSize();
  applyDynamicNodeStyles();
  box.querySelectorAll<HTMLIFrameElement>('iframe[data-preview-node]').forEach((ifr) => {
    const node = getNode(ifr.dataset.previewNode);
    if (node) void mountCodePreviewIframe(ifr, node);
  });
  bindNodeEvents();
  renderBottomDock();
  updateHeaderStatus();
}

export function renderProjectOptions(kind: 'hyperframes' | 'remotion', currentDir: string): string {
  const matching = state.projects.filter((p) => p.kind === kind);
  const opts = [
    `<option value="">选择发现的 ${kind === 'remotion' ? 'Remotion' : 'HyperFrames'} 工程…</option>`,
  ];
  for (const p of matching) {
    opts.push(
      `<option value="${esc(p.projectDir)}" ${p.projectDir === currentDir ? 'selected' : ''}>${esc(p.label)}</option>`,
    );
  }
  return opts.join('');
}

export function renderBottomDock(): void {
  const dock = byId('bottomDock');
  if (!dock || state.viewMode !== 'canvas') {
    dock?.classList.add('hidden');
    return;
  }
  const n = getNode(state.selectedId);
  if (!n) {
    dock.classList.add('hidden');
    return;
  }

  const delBtn =
    n.type !== 'master'
      ? `<span class="dock-sep">|</span><button id="dkDelete" type="button" class="btn btn-ghost">删除 ⌫</button>`
      : '';

  if (n.type === 'video') {
    dock.innerHTML = `
      <span class="mono dock-label">${esc(n.shotId || n.id)}</span>
      <input id="dkVisuals" type="text" value="${esc(n.prompt?.visuals || '')}" placeholder="镜头画面/运镜 visuals" class="dock-in-md" />
      <input id="dkAction" type="text" value="${esc(n.prompt?.action || '')}" placeholder="动作/变化 action" class="dock-in-md" />
      <input id="dkDur" type="number" min="2" max="30" step="1" value="${Number(n.durationSec) || 4}" title="时长(秒)" class="dock-in-num" />
      ${n.videoPath ? `<label class="dock-check"><input id="dkReuse" type="checkbox" ${n.reuseExisting !== false ? 'checked' : ''} /> 复用已有 MP4</label>` : ''}
      ${
        n.resumePending
          ? `<button id="dkResume" type="button" class="btn btn-amber">恢复运行</button>`
          : n.status === 'ambiguous'
            ? `<button id="dkRecover" type="button" class="btn btn-amber">接管 / 重置</button>`
            : `<button id="dkRunShot" type="button" class="btn btn-cta-sm">${n.videoPath ? '重跑此镜' : '生成此镜'}</button>`
      }
      ${delBtn}
    `;
    dock.classList.remove('hidden');
    const dkVis = byId<HTMLInputElement>('dkVisuals');
    if (dkVis) {
      dkVis.onchange = () => {
        pushUndoSnapshot();
        n.prompt = { ...(n.prompt || { action: '' }), visuals: dkVis.value };
        markDirty();
      };
    }
    const dkAct = byId<HTMLInputElement>('dkAction');
    if (dkAct) {
      dkAct.onchange = () => {
        pushUndoSnapshot();
        n.prompt = { ...(n.prompt || { visuals: '' }), action: dkAct.value };
        markDirty();
      };
    }
    const dkDur = byId<HTMLInputElement>('dkDur');
    if (dkDur) {
      dkDur.onchange = () => {
        pushUndoSnapshot();
        n.durationSec = Math.max(2, Math.min(30, Math.round(Number(dkDur.value) || 4)));
        dkDur.value = String(n.durationSec);
        markDirty();
      };
    }
    const ru = byId<HTMLInputElement>('dkReuse');
    if (ru) {
      ru.onchange = () => {
        pushUndoSnapshot();
        n.reuseExisting = ru.checked;
        markDirty();
      };
    }
    const resBtn = byId('dkResume');
    if (resBtn) resBtn.onclick = () => void resumeShotJob(n);
    const rec = byId('dkRecover');
    if (rec) rec.onclick = () => void recoverAmbiguousNode(n);
    const rs = byId('dkRunShot');
    if (rs) rs.onclick = () => void runSingleShot(n);
  } else if (n.type === 'hyperframes' || n.type === 'remotion') {
    const isRem = n.type === 'remotion';
    dock.innerHTML = `
      <span class="mono dock-label">${isRem ? 'REMOTION' : 'HYPERFRAMES'}</span>
      <select id="dkProjPick" class="dock-in-md">${renderProjectOptions(n.type, n.projectDir || '')}</select>
      <input id="dkProjDir" type="text" value="${esc(n.projectDir || '')}" placeholder="或手动输入 projectDir" class="dock-in-md" />
      ${
        isRem
          ? `<input id="dkCompId" type="text" value="${esc(n.compositionId || 'Main')}" placeholder="compositionId" class="dock-in-sm" />
           <input id="dkPrevUrl" type="text" value="${esc(n.previewUrl || '')}" placeholder="本地 Studio URL" class="dock-in-sm" />`
          : `<input id="dkEntry" type="text" value="${esc(n.entryPoint || 'index.html')}" placeholder="entryPoint" class="dock-in-sm" />`
      }
      <button id="dkReloadLive" type="button" class="btn btn-cta-sm">刷新实时预览</button>
      ${delBtn}
    `;
    dock.classList.remove('hidden');
    const pick = byId<HTMLSelectElement>('dkProjPick');
    const dirInput = byId<HTMLInputElement>('dkProjDir');
    if (pick) {
      pick.onchange = () => {
        if (!pick.value) return;
        pushUndoSnapshot();
        n.projectDir = pick.value;
        if (dirInput) dirInput.value = pick.value;
        state.livePreviewIds.add(n.id);
        markDirty();
        renderNodes();
      };
    }
    if (dirInput) {
      dirInput.onchange = () => {
        pushUndoSnapshot();
        n.projectDir = dirInput.value.trim() || undefined;
        markDirty();
      };
    }
    if (isRem) {
      const compEl = byId<HTMLInputElement>('dkCompId');
      if (compEl) {
        compEl.onchange = () => {
          pushUndoSnapshot();
          n.compositionId = compEl.value.trim() || 'Main';
          markDirty();
        };
      }
      const prevEl = byId<HTMLInputElement>('dkPrevUrl');
      if (prevEl) {
        prevEl.onchange = () => {
          pushUndoSnapshot();
          n.previewUrl = prevEl.value.trim() || undefined;
          markDirty();
        };
      }
    } else {
      const entryEl = byId<HTMLInputElement>('dkEntry');
      if (entryEl) {
        entryEl.onchange = () => {
          pushUndoSnapshot();
          n.entryPoint = entryEl.value.trim() || 'index.html';
          markDirty();
        };
      }
    }
    const reloadBtn = byId('dkReloadLive');
    if (reloadBtn) {
      reloadBtn.onclick = () => {
        state.livePreviewIds.add(n.id);
        renderNodes();
        toast('已刷新实时预览');
      };
    }
  } else if (n.type === 'image') {
    dock.innerHTML = `
      <span class="mono dock-label">FRAME</span>
      <input id="dkImgPath" type="text" value="${esc(n.imagePath || '')}" placeholder="工作区内图片路径 (如 .pi/images/hero.png)" class="dock-in-lg" />
      ${delBtn}
    `;
    dock.classList.remove('hidden');
    const imgIn = byId<HTMLInputElement>('dkImgPath');
    if (imgIn) {
      imgIn.onchange = () => {
        pushUndoSnapshot();
        n.imagePath = imgIn.value.trim() || undefined;
        markDirty();
        renderNodes();
      };
    }
  } else if (n.type === 'audio') {
    dock.innerHTML = `
      <span class="mono dock-label">AUDIO</span>
      <input id="dkAudPath" type="text" value="${esc(n.audioPath || '')}" placeholder="音频文件路径 (mp3/wav) 或留空用 TTS" class="dock-in-lg" />
      <input id="dkTtsLine" type="text" value="${esc(n.ttsLine || '')}" placeholder="旁白文案" class="dock-in-md" />
      ${delBtn}
    `;
    dock.classList.remove('hidden');
    const audIn = byId<HTMLInputElement>('dkAudPath');
    if (audIn) {
      audIn.onchange = () => {
        pushUndoSnapshot();
        n.audioPath = audIn.value.trim() || undefined;
        markDirty();
        renderNodes();
      };
    }
    const ttsIn = byId<HTMLInputElement>('dkTtsLine');
    if (ttsIn) {
      ttsIn.onchange = () => {
        pushUndoSnapshot();
        n.ttsLine = ttsIn.value;
        markDirty();
      };
    }
  } else if (n.type === 'prompt') {
    dock.innerHTML = `
      <span class="mono dock-label">SCRIPT</span>
      <input id="dkStyle" type="text" value="${esc(n.style || '')}" placeholder="全片风格 style" class="dock-in-md" />
      <input id="dkCopy" type="text" value="${esc(n.copy || '')}" placeholder="脚本摘要" class="dock-in-lg" />
      ${delBtn}
    `;
    dock.classList.remove('hidden');
    const styleIn = byId<HTMLInputElement>('dkStyle');
    if (styleIn) {
      styleIn.onchange = () => {
        pushUndoSnapshot();
        n.style = styleIn.value;
        markDirty();
      };
    }
    const copyIn = byId<HTMLInputElement>('dkCopy');
    if (copyIn) {
      copyIn.onchange = () => {
        pushUndoSnapshot();
        n.copy = copyIn.value;
        markDirty();
        renderNodes();
      };
    }
  } else {
    dock.innerHTML = `
      <span class="mono dock-label">MASTER REVIEW</span>
      <span class="dock-hint">点击成片画面可落审片点 (${(n.pins || []).length} 条)</span>
    `;
    dock.classList.remove('hidden');
  }

  const dkDel = byId('dkDelete');
  if (dkDel) dkDel.onclick = () => deleteNode(n.id);
}

export function deleteNode(id: string): void {
  const n = getNode(id);
  if (!n || n.type === 'master' || !state.doc) return;
  pushUndoSnapshot();
  state.doc.nodes = state.doc.nodes.filter((x) => x.id !== id);
  state.doc.edges = state.doc.edges.filter((e) => e.from !== id && e.to !== id);
  state.livePreviewIds.delete(id);
  state.simPlaying.delete(id);
  if (state.selectedId === id) state.selectedId = null;
  markDirty();
  renderNodes();
  renderWires();
  toast(`已删除 ${n.category}`);
}

function bindNodeEvents(): void {
  const box = byId('nodesContainer');
  if (!box) return;

  box.querySelectorAll<HTMLElement>('.node-wrap').forEach((wrap) => {
    wrap.addEventListener('mousedown', (e) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.closest('button') ||
        target?.closest('.scrub-bar') ||
        target?.closest('.port-out') ||
        target?.closest('.port-in')
      ) {
        return;
      }
      e.stopPropagation();
      const id = wrap.dataset.node || '';
      const n = getNode(id);
      if (!n) return;
      const wasSel = state.selectedId === id;
      selectNode(id);
      const sx = e.clientX;
      const sy = e.clientY;
      const ox = n.x;
      const oy = n.y;
      let dragged = false;
      let pushed = false;

      const onMove = (ev: MouseEvent) => {
        const dx = (ev.clientX - sx) / state.zoom;
        const dy = (ev.clientY - sy) / state.zoom;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragged = true;
        if (!dragged) return;
        if (!pushed) {
          pushUndoSnapshot();
          pushed = true;
        }
        n.x = Math.round(ox + dx);
        n.y = Math.round(oy + dy);
        wrap.style.left = `${n.x}px`;
        wrap.style.top = `${n.y}px`;
        scheduleRenderWires();
      };
      const onUp = (ev: MouseEvent) => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        if (dragged) {
          syncWorldSize();
          markDirty();
        } else if (wasSel && n.type === 'master') {
          const vb = wrap.querySelector<HTMLElement>('[data-vid-box]');
          if (vb) {
            const r = vb.getBoundingClientRect();
            const px = Math.round(((ev.clientX - r.left) / r.width) * 100);
            const py = Math.round(((ev.clientY - r.top) / r.height) * 100);
            if (py > 10 && py < 84) {
              pushUndoSnapshot();
              const v = byId<HTMLVideoElement>(`vid-${n.id}`);
              const t = v ? v.currentTime : 0;
              n.pins = n.pins || [];
              n.pins.push({
                num: n.pins.length + 1,
                x: px,
                y: py,
                timeSec: Number(t.toFixed(1)),
                author: 'Reviewer',
                note: `${fmtTC(t)} 审片意见`,
              });
              markDirty();
              renderNodes();
              toast(`已在 ${fmtTC(t)} 添加 #${n.pins.length} 审片点`);
            }
          }
        }
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  });

  box.querySelectorAll<HTMLElement>('.port-out').forEach((po) => {
    po.addEventListener('mousedown', (e) => {
      e.stopPropagation();
      const [fromId = '', fromPort = ''] = (po.dataset.out || '').split(':');
      const src = getNode(fromId);
      const vpEl = byId('viewport');
      if (!src || !vpEl) return;
      const p1 = portXY(src, fromPort, true);
      state.dragCable = { fromId, fromPort, x1: p1.x, y1: p1.y, x2: p1.x + 16, y2: p1.y };
      const vpR = vpEl.getBoundingClientRect();

      const onMove = (ev: MouseEvent) => {
        if (!state.dragCable) return;
        state.dragCable.x2 = (ev.clientX - vpR.left - state.panX) / state.zoom;
        state.dragCable.y2 = (ev.clientY - vpR.top - state.panY) / state.zoom;
        scheduleRenderWires();
      };
      const onUp = (ev: MouseEvent) => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        const hit = (ev.target as HTMLElement | null)?.closest<HTMLElement>('.port-in');
        if (hit && state.dragCable && state.doc) {
          const [toId = '', toPort = ''] = (hit.dataset.in || '').split(':');
          if (toId && toId !== state.dragCable.fromId) {
            pushUndoSnapshot();
            state.doc.edges = state.doc.edges.filter(
              (ed) => !(ed.to === toId && ed.toPort === toPort),
            );
            state.doc.edges.push({
              from: state.dragCable.fromId,
              fromPort: state.dragCable.fromPort,
              to: toId,
              toPort,
            });
            markDirty();
            toast('已连接节点端口');
          }
        }
        state.dragCable = null;
        renderWires();
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  });

  const PLAY_SVG =
    '<svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor" class="play-svg"><path d="M8 5v14l11-7z"/></svg>';
  const PAUSE_SVG =
    '<svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/></svg>';
  const SOUND_ON_SVG =
    '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>';
  const SOUND_OFF_SVG =
    '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="m22 9-6 6M16 9l6 6"/></svg>';

  box.querySelectorAll<HTMLVideoElement>('video[id^="vid-"]').forEach((v) => {
    const id = v.id.slice(4);
    const playBtn = box.querySelector<HTMLButtonElement>(
      `.play-trigger[data-play="${CSS.escape(id)}"]`,
    );
    const wrap = v.closest('.node-wrap');
    if (wrap) {
      wrap.addEventListener(
        'pointerenter',
        () => {
          if (v.preload === 'none') v.preload = 'metadata';
        },
        { once: true },
      );
    }
    v.onplay = () => {
      if (playBtn) playBtn.innerHTML = PAUSE_SVG;
    };
    v.onpause = () => {
      if (playBtn) playBtn.innerHTML = PLAY_SVG;
    };
    v.ontimeupdate = () => {
      const tc = byId(`tc-${id}`);
      const bar = byId(`bar-${id}`);
      if (tc) tc.textContent = fmtTC(v.currentTime);
      if (bar && v.duration) bar.style.width = `${(v.currentTime / v.duration) * 100}%`;
    };
  });

  box.querySelectorAll<HTMLAudioElement>('audio[id^="aud-"]').forEach((a) => {
    const id = a.id.slice(4);
    const playBtn = box.querySelector<HTMLButtonElement>(
      `.play-trigger[data-play="${CSS.escape(id)}"]`,
    );
    a.onplay = () => {
      if (playBtn) playBtn.innerHTML = PAUSE_SVG;
    };
    a.onpause = () => {
      if (playBtn) playBtn.innerHTML = PLAY_SVG;
    };
    a.ontimeupdate = () => {
      const tc = byId(`tc-${id}`);
      const bar = byId(`bar-${id}`);
      if (tc) tc.textContent = fmtTC(a.currentTime);
      if (bar && a.duration) bar.style.width = `${(a.currentTime / a.duration) * 100}%`;
    };
  });

  box.querySelectorAll<HTMLButtonElement>('.play-trigger').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const id = btn.dataset.play || '';
      const n = getNode(id);
      if (!n) return;

      const vid = byId<HTMLVideoElement>(`vid-${id}`);
      if (vid) {
        if (vid.preload === 'none') vid.preload = 'metadata';
        if (vid.paused) vid.play().catch(() => {});
        else vid.pause();
        return;
      }
      const aud = byId<HTMLAudioElement>(`aud-${id}`);
      if (aud) {
        if (aud.paused) {
          aud.play().catch(() => {});
          state.simPlaying.add(id);
        } else {
          aud.pause();
          state.simPlaying.delete(id);
        }
        return;
      }
      if (n.type === 'audio' && window.speechSynthesis) {
        if (state.simPlaying.has(id)) {
          window.speechSynthesis.cancel();
          state.simPlaying.delete(id);
          btn.innerHTML = PLAY_SVG;
        } else {
          window.speechSynthesis.cancel();
          const u = new SpeechSynthesisUtterance(n.ttsLine || '独立音轨试听');
          u.lang = 'zh-CN';
          u.onend = () => {
            state.simPlaying.delete(id);
            btn.innerHTML = PLAY_SVG;
          };
          window.speechSynthesis.speak(u);
          state.simPlaying.add(id);
          btn.innerHTML = PAUSE_SVG;
        }
        return;
      }
      if (n.type === 'hyperframes' || n.type === 'remotion') {
        const ifr = byId<HTMLIFrameElement>(`iframe-${id}`);
        if (state.simPlaying.has(id)) {
          state.simPlaying.delete(id);
          btn.innerHTML = PLAY_SVG;
          ifr?.contentWindow?.postMessage({ type: 'pi-studio:pause' }, '*');
        } else {
          state.simPlaying.add(id);
          btn.innerHTML = PAUSE_SVG;
          ifr?.contentWindow?.postMessage({ type: 'pi-studio:play' }, '*');
        }
      }
    };
  });

  box.querySelectorAll<HTMLButtonElement>('.sound-trigger').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const id = btn.dataset.sound || '';
      state.soundNodeId = state.soundNodeId === id ? null : id;
      box.querySelectorAll<HTMLVideoElement>('video[id^="vid-"]').forEach((v) => {
        v.muted = v.id !== `vid-${state.soundNodeId}`;
      });
      box.querySelectorAll<HTMLButtonElement>('.sound-trigger').forEach((b) => {
        const active = b.dataset.sound === state.soundNodeId;
        b.classList.toggle('active', active);
        b.innerHTML = active ? SOUND_ON_SVG : SOUND_OFF_SVG;
      });
    };
  });

  box.querySelectorAll<HTMLElement>('.scrub-bar').forEach((bar) => {
    bar.addEventListener('mousedown', (e) => {
      e.stopPropagation();
      const id = bar.dataset.scrub || '';
      const n = getNode(id);
      if (!n) return;
      const scrub = (ev: MouseEvent) => {
        const r = bar.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width)));
        const vid = byId<HTMLVideoElement>(`vid-${id}`);
        const aud = byId<HTMLAudioElement>(`aud-${id}`);
        if (vid?.duration) {
          vid.currentTime = ratio * vid.duration;
          return;
        }
        if (aud?.duration) {
          aud.currentTime = ratio * aud.duration;
          return;
        }
        const t = Number((ratio * (n.durationSec || 4)).toFixed(2));
        state.simTimes.set(id, t);
        const tc = byId(`tc-${id}`);
        const fill = byId(`bar-${id}`);
        if (tc) tc.textContent = fmtTC(t);
        if (fill) fill.style.width = `${ratio * 100}%`;
        const ifr = byId<HTMLIFrameElement>(`iframe-${id}`);
        ifr?.contentWindow?.postMessage({ type: 'pi-studio:seek', timeSec: t }, '*');
      };
      scrub(e);
      const mv = (ev: MouseEvent) => scrub(ev);
      const up = () => {
        window.removeEventListener('mousemove', mv);
        window.removeEventListener('mouseup', up);
      };
      window.addEventListener('mousemove', mv);
      window.addEventListener('mouseup', up);
    });
  });

  box.querySelectorAll<HTMLButtonElement>('.live-toggle').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const id = btn.dataset.live || '';
      const n = getNode(id);
      if (!n) return;
      if (!BOOT.projectTrusted) {
        toast('实时预览需要受信任项目');
        return;
      }
      if (!n.projectDir && !n.previewUrl) {
        selectNode(id);
        toast('请先在底部选择或输入 projectDir');
        return;
      }
      if (state.livePreviewIds.has(id)) state.livePreviewIds.delete(id);
      else state.livePreviewIds.add(id);
      renderNodes();
    };
  });

  box.querySelectorAll<HTMLButtonElement>('.recover-trigger').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const n = getNode(btn.dataset.recover);
      if (n) void recoverAmbiguousNode(n);
    };
  });
}

function overlapsAny(x: number, y: number, w: number, h: number): boolean {
  const px = 28;
  const py = 44;
  return (state.doc?.nodes || []).some(
    (o) => !(x + w + px < o.x || x > o.x + o.w + px || y + h + py < o.y || y > o.y + o.h + py),
  );
}

function findOpenSpot(w: number, h: number): { x: number; y: number } {
  const candidates: Array<[number, number]> = [
    [68, 520],
    [452, 690],
    [892, 540],
    [68, 48],
    [892, 48],
    [1396, 230],
  ];
  for (const [cx, cy] of candidates) {
    if (!overlapsAny(cx, cy, w, h)) return { x: cx, y: cy };
  }
  const k = state.spawnSeq++ % 8;
  return { x: 452 + k * 46, y: 120 + k * 46 };
}

export function spawnNode(kind: StudioNodeType): void {
  if (!state.doc) return;
  pushUndoSnapshot();
  const seq = ++state.spawnSeq;
  const id = `${kind}-${Date.now().toString().slice(-4)}-${seq}`;
  const [w, h]: [number, number] =
    kind === 'audio'
      ? [316, 64]
      : kind === 'image'
        ? [276, 156]
        : kind === 'prompt'
          ? [268, 204]
          : [316, 178];
  const spot = findOpenSpot(w, h);
  let node: StudioNode;
  if (kind === 'prompt') {
    node = {
      id,
      type: 'prompt',
      category: 'SCRIPT',
      meta: 'SHOT BRIEF',
      x: spot.x,
      y: spot.y,
      w,
      h,
      heading: '补充镜头提示词',
      copy: '在此填写镜头描述或风格标签。',
      tags: [state.doc.aspectRatio],
      inputs: [],
      outputs: [{ id: 'out-p1', y: 102 }],
    };
  } else if (kind === 'image') {
    node = {
      id,
      type: 'image',
      category: 'FRAME · REF',
      meta: 'IMAGE',
      x: spot.x,
      y: spot.y,
      w,
      h,
      inputs: [],
      outputs: [{ id: 'out-img', y: 78 }],
    };
  } else if (kind === 'hyperframes') {
    const firstHf = state.projects.find((p) => p.kind === 'hyperframes');
    node = {
      id,
      type: 'hyperframes',
      category: 'CODE · HYPERFRAMES',
      meta: '60FPS LIVE HTML',
      status: 'local',
      x: spot.x,
      y: spot.y,
      w,
      h,
      durationSec: 4,
      projectDir: firstHf?.projectDir,
      entryPoint: firstHf?.entryPoint || 'index.html',
      inputs: [{ id: 'in-shots', y: 89 }],
      outputs: [{ id: 'out-vid', y: 89 }],
    };
  } else if (kind === 'remotion') {
    const firstRem = state.projects.find((p) => p.kind === 'remotion');
    node = {
      id,
      type: 'remotion',
      category: 'CODE · REMOTION',
      meta: 'COMPOSITION',
      status: 'local',
      x: spot.x,
      y: spot.y,
      w,
      h,
      durationSec: 4,
      projectDir: firstRem?.projectDir,
      compositionId: firstRem?.compositionId || 'Main',
      inputs: [{ id: 'in-shots', y: 89 }],
      outputs: [{ id: 'out-vid', y: 89 }],
    };
  } else if (kind === 'audio') {
    node = {
      id,
      type: 'audio',
      category: 'AUDIO',
      meta: 'TRACK',
      x: spot.x,
      y: spot.y,
      w,
      h,
      durationSec: 8,
      ttsLine: '新增独立旁白音轨试听。',
      inputs: [],
      outputs: [{ id: 'out-aud', y: 32 }],
    };
  } else {
    const usedIds = new Set(
      state.doc.nodes.filter((n) => n.type === 'video').map((n) => n.shotId || n.id),
    );
    let shotNum = 1;
    let sid = `shot-${String(shotNum).padStart(2, '0')}`;
    while (usedIds.has(sid)) {
      shotNum += 1;
      sid = `shot-${String(shotNum).padStart(2, '0')}`;
    }
    node = {
      id,
      type: 'video',
      category: `VIDEO · ${sid.toUpperCase()}`,
      meta: (BOOT.defaultModel || 'seedance').toUpperCase(),
      shotId: sid,
      status: 'draft',
      x: spot.x,
      y: spot.y,
      w,
      h,
      durationSec: 4,
      prompt: { visuals: 'Cinematic medium shot', action: 'Smooth camera motion' },
      inputs: [
        { id: 'in-first', y: 64 },
        { id: 'in-prompt', y: 116 },
      ],
      outputs: [{ id: 'out-vid', y: 89 }],
    };
  }
  state.doc.nodes.push(node);
  state.selectedId = node.id;
  markDirty();
  renderNodes();
  renderWires();
  toast(`已创建 ${node.category} 节点`);
}
