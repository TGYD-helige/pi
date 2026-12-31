import { inPane, tr, workspace } from './locale';

type ImageInfo = { name: string; size: number; modified: number };
type Listing = { items: ImageInfo[]; partial: boolean };
type Reference = ImageInfo & { digest: string };
type CanvasNode = {
  name: string;
  pic: string;
  pixels: number;
  item: Reference;
  parent: number | null;
  a: number;
  b: number;
  stale?: boolean;
};
type Position = [number, number];
type Lineage = [stem: string, name: string, digest: string];
type Layout = {
  selected?: string;
  brief?: Position;
  copy?: string;
  positions?: Record<string, Position>;
  parents?: Lineage[];
};
type ReferenceAction = 'edit' | 'quote' | 'video';
type Draft = { stem: string; text: string };
type Drag = { pointerId: number; id: number | null; a: number; b: number; moved?: boolean };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`#${id}`)!;
const view = $('view'),
  world = $('world'),
  mapBox = $('mapBox'),
  track = $<HTMLInputElement>('track'),
  fileInput = $<HTMLInputElement>('file'),
  modal = $<HTMLDialogElement>('modal'),
  moveTool = $('moveTool'),
  selectTool = $('selectTool');
if (document.documentElement.lang === 'en') {
  for (const el of document.querySelectorAll<HTMLElement>('[data-en]'))
    el.firstChild!.textContent = el.dataset.en!;
  for (const el of document.querySelectorAll<HTMLElement>('[data-title-en]'))
    el.title = el.dataset.titleEn!;
}
const scope = decodeURIComponent(workspace),
  storageKey = `pi-image:${scope}`;
let hand = false,
  wire = '默认',
  side = inPane,
  brief = { a: 0, b: 0 },
  copy = tr('写下画面主题、构图和光线…', 'Describe the subject, composition and lighting…'),
  nodes: CanvasNode[] = [],
  sel = 0,
  z = 1,
  x = 0,
  y = 0,
  drag: Drag | null = null;
let busy = false,
  timer: number | undefined;
const remembered = (): Layout => {
  try {
    return JSON.parse(localStorage.getItem(storageKey) || '{}') || {};
  } catch {
    return {};
  }
};
const store = (value: Layout) => {
  try {
    localStorage.setItem(storageKey, JSON.stringify({ ...remembered(), ...value }));
  } catch {
    notice(tr('无法在此浏览器保存布局', 'This browser could not save the layout.'));
  }
};
function saveSelection() {
  if (nodes[sel]) store({ selected: nodes[sel].name });
}
function notice(text: string) {
  clearTimeout(timer);
  $('notice').hidden = false;
  $('notice').textContent = text;
  timer = setTimeout(() => ($('notice').hidden = true), 4500);
}
function request(action: 'list'): Promise<Listing>;
function request(action: 'load', args: { item: ImageInfo }, timeoutMs: number): Promise<Blob>;
function request(action: 'import', args: { file: File }): Promise<string>;
function request(action: 'new'): Promise<Draft>;
function request(action: ReferenceAction, args: { item: Reference }): Promise<Draft>;
function request(action: string, args: object = {}, timeoutMs = 31000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const timeout = setTimeout(() => {
      port1.postMessage('cancel');
      port1.close();
      reject(
        Error(tr('请求超时，请刷新检查结果', 'Request timed out. Refresh to check the result.')),
      );
    }, timeoutMs);
    port1.onmessage = ({ data }) => {
      clearTimeout(timeout);
      port1.close();
      if (data.error) reject(Error(data.error));
      else resolve(data.data);
    };
    parent.postMessage({ type: 'pi-image:request', scope, action, ...args }, location.origin, [
      port2,
    ]);
  });
}
async function run(fn: () => Promise<void>) {
  if (busy) {
    notice(tr('正在读取图片，请稍候', 'Loading images…'));
    return;
  }
  busy = true;
  try {
    await fn();
  } catch (e) {
    notice(
      e instanceof Error
        ? e.message
        : tr('操作失败，请重试', 'Could not complete the action. Try again.'),
    );
    if (!nodes.length)
      $('empty').textContent = tr(
        '无法加载，请刷新重试',
        'Could not load images. Refresh to retry.',
      );
  } finally {
    busy = false;
  }
}
async function digest(file: Blob) {
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, '0')).join('');
}
function valid(pos: unknown): pos is Position {
  return (
    Array.isArray(pos) &&
    pos.length === 2 &&
    pos.every((v) => Number.isFinite(v) && Math.abs(v) < 1e6)
  );
}
const sameFile = (a: ImageInfo, b: ImageInfo) =>
  a.name === b.name && a.modified === b.modified && a.size === b.size;
let failed: ImageInfo[] = [];
async function preview(info: ImageInfo, remaining: number, deadline: number) {
  const file = await request('load', { item: info }, deadline - performance.now());
  const pic = URL.createObjectURL(file);
  const img = new Image();
  let timer: number | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(reject, deadline - performance.now());
      img.onload = () => {
        const pixels = img.naturalWidth * img.naturalHeight;
        if (!pixels || pixels > Math.min(16 * 1024 ** 2, remaining))
          reject(Error(tr('图片像素过多', 'Image exceeds the pixel limit.')));
        else img.decode().then(resolve, reject);
      };
      img.onerror = reject;
      img.src = pic;
    });
    const pixels = img.naturalWidth * img.naturalHeight;
    const item = { ...info, digest: await digest(file) };
    return { item, pic, pixels };
  } catch (error) {
    URL.revokeObjectURL(pic);
    throw error;
  } finally {
    clearTimeout(timer);
    img.removeAttribute('src');
  }
}
async function refresh(preferred?: string, watch = false) {
  const deadline = performance.now() + 31000;
  const initial = nodes[sel];
  const { items, partial } = await request('list');
  const reuse = watch || !!preferred;
  const cached = (info: ImageInfo) => nodes.find((n) => !n.stale && sameFile(n.item, info));
  const ignored = (info: ImageInfo) => failed.some((item) => sameFile(item, info));
  if (watch) {
    // Batch writes arrive individually. Follow new files without redrawing unchanged listings.
    const stems = [...pending.keys()];
    preferred = items
      .filter(
        (info) =>
          !cached(info) && !ignored(info) && stems.some((stem) => info.name.startsWith(stem)),
      )
      .at(-1)?.name;
    if (!preferred) return;
  }
  type Preview = Awaited<ReturnType<typeof preview>>;
  const loaded = new Map<string, Preview>();
  const skippedFiles: ImageInfo[] = [];
  let skipped = partial;
  let remaining = 64 * 1024 ** 2;
  // The host returns the most recent files last. Preserve original order for the layout.
  for (const info of [...items].reverse()) {
    const existing = cached(info);
    const expired = performance.now() >= deadline;
    try {
      if (remaining === 0 || (reuse && ignored(info))) {
        skippedFiles.push(info);
        skipped = true;
        continue;
      }
      let image: Preview | undefined = reuse || expired ? existing : undefined;
      if (!image && !expired) image = await preview(info, remaining, deadline);
      if (!image || image.pixels > remaining) {
        skipped = true;
        continue;
      }
      remaining -= image.pixels;
      loaded.set(info.name, image);
    } catch {
      skipped = true;
      skippedFiles.push(info);
    }
  }
  failed = skippedFiles;
  if (drag || nodes[sel] !== initial || (preferred && !loaded.has(preferred)))
    preferred = nodes[sel]?.name;
  const dragged = drag?.id != null && drag.id >= 0 ? nodes[drag.id] : undefined;
  // Loading can span several drags and edits. Apply the latest layout in one synchronous pass.
  const old = remembered();
  const next: CanvasNode[] = [];
  const editing = document.activeElement === briefText;
  if (!editing && drag?.id !== -1 && valid(old.brief)) [brief.a, brief.b] = old.brief;
  if (!editing && typeof old.copy === 'string') copy = old.copy.slice(0, briefText.maxLength);
  // A reference may have been touched after its children. Place parents first.
  const parents = Array.isArray(old.parents) ? old.parents : [];
  const sourceOf = (name: string) =>
    parents.find(
      (pair) => Array.isArray(pair) && typeof pair[0] === 'string' && name.startsWith(pair[0]),
    );
  const ordered: ImageInfo[] = [];
  const visited = new Set<string>();
  function visit(item: ImageInfo | undefined) {
    if (!item || visited.has(item.name)) return;
    visited.add(item.name);
    const source = sourceOf(item.name)?.[1];
    if (source) visit(items.find((row) => row.name === source));
    ordered.push(item);
  }
  items.forEach(visit);
  for (const { name } of ordered) {
    const image = loaded.get(name);
    if (!image) continue;
    const { item, pic, pixels } = image;
    const source = sourceOf(name);
    const idx = source
      ? next.findIndex((n) => n.name === source[1] && n.item.digest === source[2])
      : -1;
    const parent = idx < 0 ? null : idx;
    let a = idx < 0 ? 388 : next[idx].a + 388,
      b = idx < 0 ? 0 : next[idx].b;
    const pos = old.positions?.[name];
    if (dragged?.name === name) ({ a, b } = dragged);
    else if (valid(pos)) [a, b] = pos;
    else
      while (next.some((n) => Math.abs(n.a - a) < 320 && Math.abs(n.b - b) < 260)) {
        b += 290;
        if (idx < 0 && b >= 870) {
          a += 388;
          b = 0;
        }
      }
    next.push({ name, pic, pixels, item, parent, a, b });
  }
  for (const node of nodes)
    if (!next.some((n) => n.pic === node.pic)) URL.revokeObjectURL(node.pic);
  nodes = next;
  sel = nodes.findIndex((n) => n.name === (preferred || old.selected));
  // Pointer capture belongs to the view. Rebind the drag unless its image disappeared.
  if (drag && dragged) {
    if (sel >= 0) drag.id = sel;
    else {
      const { pointerId } = drag;
      drag = null;
      if (view.hasPointerCapture(pointerId)) view.releasePointerCapture(pointerId);
    }
  }
  if (sel < 0) sel = Math.max(0, nodes.length - 1);
  if (!drag) selected = true;
  $('empty').textContent = tr(
    '导入参考图，或在对话中生成图片后刷新 .pi/images',
    'Import a reference or generate an image in chat and refresh .pi/images.',
  );
  $('empty').hidden = !!nodes.length;
  document.body.classList.toggle('loaded', !!nodes.length);
  draw();
  if (!editing && !drag) fitCanvas();
  if (preferred) saveSelection();
  if (skipped)
    notice(
      tr(
        '部分文件未显示，请检查文件名、大小、像素、数量或读取权限',
        'Some files were skipped. Check file names, size, resolution, count and read access.',
      ),
    );
}
const label = (i: number) => String(i + 1).padStart(2, '0'),
  esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
function fitCanvas() {
  if (side || !view.clientWidth) {
    return;
  }
  const l = Math.min(brief.a, ...nodes.map((n) => n.a)),
    t = Math.min(brief.b, ...nodes.map((n) => n.b)),
    w = Math.max(brief.a, ...nodes.map((n) => n.a)) + 300 - l,
    h = Math.max(brief.b, ...nodes.map((n) => n.b)) + 235 - t;
  z = Math.max(0.06, Math.min((view.clientWidth - 115) / w, (view.clientHeight - 145) / h, 1.35));
  x = (view.clientWidth - w * z) / 2 - l * z;
  y = (view.clientHeight - h * z) / 2 - t * z;
  transform();
}
function transform() {
  mini();
  world.style.transform = `translate(${x}px,${y}px) scale(${z})`;
  $('pct').textContent = `${Math.round(z * 100)}%`;
  view.style.backgroundPosition = `${x}px ${y}px`;
}
function zoom(k: number, a = view.clientWidth / 2, b = view.clientHeight / 2) {
  const v = Math.max(0.08, Math.min(4, z * k));
  x = a - ((a - x) * v) / z;
  y = b - ((b - y) * v) / z;
  z = v;
  transform();
}
let selected = true;
const colors = ['#3da2ff', '#4abaff', '#57d8ff', '#77efef', '#b1ffdf', '#fff1a3'];
function positionEdges() {
  const cards = world.querySelectorAll<HTMLElement>('.card');
  for (const edge of world.querySelectorAll<SVGGElement>('[data-edge]')) {
    const i = Number(edge.dataset.edge);
    const n = nodes[i];
    if (n.parent === null) continue;
    const p = nodes[n.parent];
    const x = p.a + 305.5,
      y = p.b + cards[n.parent + 1].offsetHeight * 0.56;
    const u = n.a - 5.5,
      v = n.b + cards[i + 1].offsetHeight * 0.56;
    const k = u >= x ? (u - x) / 2 : 6.25 * Math.sqrt(x - u);
    const d =
      'M' +
      x +
      ',' +
      y +
      (wire === '折线' ? ` H${x + 32} V${v} H${u}` : ` C${x + k},${y} ${u - k},${v} ${u},${v}`);
    for (const path of edge.querySelectorAll('path')) path.setAttribute('d', d);
  }
}
function title(n: CanvasNode) {
  if (/^ref-[a-f0-9-]{36}\./.test(n.name)) return tr('导入参考图', 'Imported reference');
  if (/^studio-[a-f0-9-]{36}/.test(n.name)) return tr('生成版本', 'Generated version');
  return n.name;
}
// Keep the editable node mounted across asynchronous image updates, including IME input.
world.innerHTML =
  `<svg></svg><div class="card" data-i="-1"><div class="tag">☰ ${tr('创意简报', 'Creative brief')}<span>${tr('最多 1000 字', '1,000 chars')}</span></div>` +
  `<textarea class="brief" maxlength="1000" aria-label="${tr('创意简报', 'Creative brief')}"></textarea></div><div class="photos"></div>`;
const edges = world.querySelector('svg')!,
  briefCard = world.querySelector<HTMLElement>('.card')!,
  briefText = briefCard.querySelector<HTMLTextAreaElement>('.brief')!,
  photos = world.querySelector<HTMLElement>('.photos')!;
function draw() {
  let paths = '',
    cards = '';
  nodes.forEach((n, i) => {
    if (n.parent !== null && wire !== '隐藏') {
      const active = selected && (i === sel || n.parent === sel);
      paths +=
        '<g data-edge="' +
        i +
        '"><path fill="none" stroke="' +
        (active ? '#2787ff' : 'var(--wire)') +
        '" stroke-width="' +
        (active ? 2 : 1) +
        '"/>';
      if (active) {
        paths +=
          '<g class="shot-flow" fill="none" stroke-width="2.5" stroke-linecap="round" pointer-events="none">';
        colors.forEach((color, j) => {
          const length = 36 - j * 6;
          paths +=
            '<path stroke="' +
            color +
            '" stroke-dasharray="' +
            length +
            ' ' +
            (190 - length) +
            '" style="animation-delay:' +
            -54 * j +
            'ms"/>';
        });
        paths += '</g>';
      }
      paths += '</g>';
    }
    cards +=
      '<div data-i="' +
      i +
      '" class="card ' +
      (selected && i === sel ? 'sel' : '') +
      '" style="left:' +
      n.a +
      'px;top:' +
      n.b +
      'px">' +
      (n.parent != null ? '<i class="port left"></i>' : '') +
      (nodes.some((q) => q.parent === i) ? '<i class="port right"></i>' : '') +
      '<div class=tag>▧ <b>' +
      esc(title(n)) +
      '</b><span>V' +
      label(i) +
      '</span>' +
      '</div><div class="photo " style="background-image:url(' +
      n.pic +
      ')"></div>' +
      '</div>';
  });
  edges.innerHTML = paths;
  briefCard.style.left = `${brief.a}px`;
  briefCard.style.top = `${brief.b}px`;
  if (document.activeElement !== briefText) briefText.value = copy;
  photos.innerHTML = cards;
  sync();
  positionEdges();
}
view.onpointerdown = (e) => {
  if (drag) return;
  if (!(e.target instanceof Element) || e.target.closest('button,.bar,.brief,#settings,#mapBox'))
    return;
  const card = !hand && e.target.closest<HTMLElement>('.card');
  const id = card ? Number(card.dataset.i) : null;
  drag = { pointerId: e.pointerId, id, a: e.clientX, b: e.clientY };
  if (!hand) {
    const next = id !== null && id >= 0;
    if (next !== selected || (next && sel !== id)) {
      selected = next;
      if (next) sel = id;
      draw();
    }
  }
  view.setPointerCapture(e.pointerId);
};
view.onpointermove = (e) => {
  if (drag?.pointerId !== e.pointerId) return;
  const dx = e.clientX - drag.a,
    dy = e.clientY - drag.b;
  drag.a = e.clientX;
  drag.b = e.clientY;
  if (drag.id == null) {
    x += dx;
    y += dy;
    transform();
  } else {
    drag.moved = true;
    const n = drag.id < 0 ? brief : nodes[sel];
    n.a += dx / z;
    n.b += dy / z;
    const el = world.querySelector<HTMLElement>(`[data-i="${drag.id}"]`);
    if (!el) return;
    el.style.left = `${n.a}px`;
    el.style.top = `${n.b}px`;
    positionEdges();
    mini();
  }
};
view.onlostpointercapture = (e) => {
  if (drag?.pointerId !== e.pointerId) return;
  if (drag.id == null) {
    drag = null;
    return;
  }
  if (!drag.moved) saveSelection();
  else if (drag.id === -1) store({ brief: [brief.a, brief.b] });
  else {
    const n = nodes[drag.id];
    const positions = { ...remembered().positions };
    delete positions[n.name];
    positions[n.name] = [n.a, n.b];
    store({
      selected: n.name,
      positions: Object.fromEntries(Object.entries(positions).slice(-100)),
    });
  }
  drag = null;
};
view.onwheel = (e) => {
  if (e.target === briefText && !e.ctrlKey) return;
  e.preventDefault();
  if (track.checked && !e.ctrlKey) {
    x -= e.deltaX;
    y -= e.deltaY;
    transform();
    return;
  }
  zoom(
    Math.exp(-e.deltaY * 0.002),
    e.clientX - view.getBoundingClientRect().left,
    e.clientY - view.getBoundingClientRect().top,
  );
};
function tool(v: boolean) {
  hand = v;
  moveTool.classList.toggle('active', v);
  selectTool.classList.toggle('active', !v);
}
function mini() {
  if (side || mapBox.hidden) return;
  const l = Math.min(-x / z, brief.a, ...nodes.map((n) => n.a)),
    t = Math.min(-y / z, brief.b, ...nodes.map((n) => n.b)),
    w = Math.max((view.clientWidth - x) / z, ...[brief, ...nodes].map((n) => n.a + 300)) - l,
    h = Math.max((view.clientHeight - y) / z, ...[brief, ...nodes].map((n) => n.b + 235)) - t;
  mapBox.innerHTML = [...nodes, brief]
    .map(
      (n, i) =>
        '<i style="left:' +
        (100 * (n.a - l)) / w +
        '%;top:' +
        (100 * (n.b - t)) / h +
        '%;width:' +
        30000 / w +
        '%;height:' +
        21000 / h +
        '%;background:' +
        (i === sel ? 'var(--lime)' : 'var(--line)') +
        '"></i>',
    )
    .join('');
  mapBox.onclick = (e) => {
    const r = mapBox.getBoundingClientRect();
    x = view.clientWidth / 2 - z * (l + (w * (e.clientX - r.left)) / r.width);
    y = view.clientHeight / 2 - z * (t + (h * (e.clientY - r.top)) / r.height);
    transform();
  };
}
function sync() {
  $('count').textContent = tr(
    `${nodes.length} 张图片`,
    `${nodes.length} ${nodes.length === 1 ? 'image' : 'images'}`,
  );
  $('toggle').textContent = side ? tr('展开工作台', 'Open studio') : tr('侧栏预览', 'Side preview');
  document.body.classList.toggle('side', side);
  $('frame').hidden = !selected && !side;
  mini();
  if (!side || !nodes.length) {
    $('choices').replaceChildren();
    $('hero').style.backgroundImage = '';
    return;
  }
  const n = nodes[sel];
  $('hero').style.backgroundImage = `url(${n.pic})`;
  $('caption').textContent = `V${label(sel)} · ${title(n)}`;
  $('choices').replaceChildren(
    ...nodes.map((node, i) => {
      const b = document.createElement('button'),
        img = new Image();
      img.src = node.pic;
      b.append(img, `V${label(i)}`);
      b.title = node.name;
      if (sel === i) b.className = 'active';
      b.onclick = () => {
        sel = i;
        selected = true;
        draw();
        saveSelection();
      };
      return b;
    }),
  );
}
function switchMode() {
  side = !side;
  selected = true;
  draw();
  fitCanvas();
}
function show(compare: boolean) {
  const n = nodes[sel];
  const other = compare
    ? ((n.parent === null ? undefined : nodes[n.parent]) ??
      nodes.find((node) => node.parent === sel) ??
      nodes[sel === 0 ? 1 : sel - 1])
    : null;
  if (compare && !other) {
    notice(tr('请先导入或生成第二张图片', 'Import or generate a second image to compare.'));
    return;
  }
  const stage = $('stage'),
    img = new Image();
  img.src = n.pic;
  stage.replaceChildren(img);
  $('heading').textContent = other ? `${title(other)} / ${title(n)}` : n.name;
  $('hint').textContent = other
    ? tr('拖动分割线对比版本', 'Drag the divider to compare versions')
    : tr(`当前版本 V${label(sel)}`, `Current version V${label(sel)}`);
  if (other) {
    const left = new Image(),
      line = document.createElement('div'),
      slider = document.createElement('input');
    left.src = other.pic;
    line.id = 'line';
    slider.type = 'range';
    slider.setAttribute('aria-label', tr('对比分割线', 'Comparison divider'));
    const updateSplit = () => {
      line.style.left = `${slider.value}%`;
      left.style.clipPath = `inset(0 ${100 - slider.valueAsNumber}% 0 0)`;
    };
    stage.append(left, line, slider);
    slider.oninput = updateSplit;
    updateSplit();
  }
  modal.showModal();
}
async function draft(action: 'new' | ReferenceAction) {
  const node = nodes[sel];
  if (action !== 'new' && !node) return;
  let result: Draft;
  try {
    result = action === 'new' ? await request('new') : await request(action, { item: node.item });
  } catch (e) {
    if (action !== 'new') node.stale = true;
    throw e;
  }
  const { stem, text } = result;
  if (action === 'edit') {
    const old = remembered();
    store({
      parents: [
        [stem, node.name, node.item.digest] satisfies Lineage,
        ...(Array.isArray(old.parents) ? old.parents : []),
      ].slice(0, 100),
    });
  }
  if (action === 'edit' || action === 'new') follow(stem);
  if (!text) {
    notice(
      tr(
        '已引用到当前对话，可继续补充要求',
        'Added to your chat draft. You can add more instructions.',
      ),
    );
    return;
  }
  $('heading').textContent = tr('复制到 Pi 对话', 'Copy to Pi chat');
  $('hint').textContent = tr(
    '独立工作台未绑定对话，请在相同工作目录使用。',
    'Open a chat in the same working folder and paste this draft.',
  );
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  $('stage').replaceChildren(area);
  modal.showModal();
  area.select();
}
// Only watch for requested stems. The composer can be left unsent.
const pending = new Map<string, number>();
let watcher: number | undefined;
function follow(stem: string) {
  pending.set(stem, Date.now() + 300000);
  if (pending.size > 8) pending.delete(pending.keys().next().value!);
  if (watcher) return;
  watcher = setInterval(async () => {
    for (const [id, end] of pending) if (Date.now() > end) pending.delete(id);
    if (!pending.size) {
      clearInterval(watcher);
      watcher = undefined;
      return;
    }
    if (busy || document.hidden || drag || modal.open || document.activeElement === briefText)
      return;
    await run(() => refresh(undefined, true));
  }, 8000);
}
$('new').onclick = () => run(() => draft('new'));
$('import').onclick = () => fileInput.click();
fileInput.onchange = () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (!file) return;
  if (file.size > 12 * 1024 ** 2) {
    notice(tr('图片不能超过 12 MiB', 'Images must be 12 MiB or smaller.'));
    return;
  }
  run(async () => refresh(await request('import', { file })));
};
$('theme').onclick = () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
};
$('refresh').onclick = () => run(() => refresh());
$('toggle').onclick = $('expand').onclick = switchMode;
$('close').onclick = () => modal.close();
modal.onclose = () => {
  if (!modal.open) $('stage').replaceChildren();
};
$('out').onclick = () => zoom(0.85);
$('in').onclick = () => zoom(1.18);
$('fit').onclick = $('pct').onclick = $('canvas').onclick = fitCanvas;
selectTool.onclick = () => tool(false);
moveTool.onclick = () => tool(true);
const grid = $<HTMLInputElement>('grid');
grid.onchange = () => (view.style.backgroundImage = grid.checked ? '' : 'none');
const wireSelect = $<HTMLSelectElement>('wire');
wireSelect.onchange = () => {
  wire = wireSelect.value;
  draw();
};
$('map').onclick = () => {
  mapBox.hidden = !mapBox.hidden;
  mini();
};
$('options').onclick = () => ($('settings').hidden = !$('settings').hidden);
briefText.oninput = () => {
  copy = briefText.value;
  store({ copy });
};
view.ondblclick = (e) => {
  // Pointer capture retargets clicks to the view while dragging.
  const card = document.elementFromPoint(e.clientX, e.clientY)?.closest('.card.sel .photo');
  if (card && world.contains(card)) show(false);
};
for (const button of document.querySelectorAll<HTMLButtonElement>('[data-action]'))
  button.onclick = () => {
    if (!nodes.length) return;
    const action = button.dataset.action;
    if (action === 'preview' || action === 'compare') show(action === 'compare');
    else if (action === 'quote' || action === 'edit' || action === 'video')
      run(() => draft(action));
  };
window.onresize = fitCanvas;
sync();
run(() => refresh());
