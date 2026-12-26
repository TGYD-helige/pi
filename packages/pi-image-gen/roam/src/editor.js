'use strict';
const $ = (id) => document.getElementById(id);
const view = $('view'),
  world = $('world'),
  mapBox = $('mapBox'),
  track = $('track'),
  moveTool = $('moveTool'),
  selectTool = $('selectTool');
const [key, pane] = location.hash.slice(1).split('&');
const scope = decodeURIComponent(key),
  storageKey = 'pi-image:' + scope;
let hand = false,
  wire = '默认',
  side = !!pane,
  brief = { a: 0, b: 0 },
  copy = '写下画面主题、构图和光线…',
  nodes = [],
  sel = 0,
  z = 1,
  x = 0,
  y = 0,
  drag;
let busy = false,
  timer;
const remembered = () => {
  try {
    return JSON.parse(localStorage.getItem(storageKey) || '{}') || {};
  } catch {
    return {};
  }
};
const store = (value) => {
  try {
    localStorage.setItem(storageKey, JSON.stringify({ ...remembered(), ...value }));
  } catch {
    notice('无法在此浏览器保存布局');
  }
};
function saveSelection() {
  if (nodes[sel]) store({ selected: nodes[sel].name });
}
function notice(text) {
  clearTimeout(timer);
  $('notice').hidden = false;
  $('notice').textContent = text;
  timer = setTimeout(() => ($('notice').hidden = true), 4500);
}
function request(action, args = {}) {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const timeout = setTimeout(() => {
      port1.postMessage('cancel');
      port1.close();
      reject(Error('请求超时，请刷新检查结果'));
    }, 31000);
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
async function run(fn) {
  if (busy) {
    notice('正在读取图片，请稍候');
    return;
  }
  busy = true;
  try {
    await fn();
  } catch (e) {
    notice(e.message);
    if (!nodes.length) $('empty').textContent = '无法加载，请刷新重试';
  } finally {
    busy = false;
  }
}
async function digest(file) {
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, '0')).join('');
}
function valid(pos) {
  return (
    Array.isArray(pos) &&
    pos.length === 2 &&
    pos.every((v) => Number.isFinite(v) && Math.abs(v) < 1e6)
  );
}
async function refresh(preferred, listing) {
  const { items, partial } = listing || (await request('list'));
  const old = remembered(),
    next = [];
  let skipped = partial;
  if (valid(old.brief)) [brief.a, brief.b] = old.brief;
  if (typeof old.copy === 'string') copy = old.copy.slice(0, 1000);
  // A reference may have been touched after its children. Place parents first.
  const parents = Array.isArray(old.parents) ? old.parents : [];
  const sourceOf = (name) =>
    parents.find(
      (pair) => Array.isArray(pair) && typeof pair[0] === 'string' && name.startsWith(pair[0]),
    );
  const ordered = [];
  const visited = new Set();
  function visit(item) {
    if (!item || visited.has(item.name)) return;
    visited.add(item.name);
    const source = sourceOf(item.name)?.[1];
    if (source) visit(items.find((row) => row.name === source));
    ordered.push(item);
  }
  items.forEach(visit);
  for (const item of ordered) {
    const { name } = item;
    const cached =
      listing &&
      nodes.find(
        (n) =>
          n.name === name &&
          n.item.modified === item.modified &&
          n.item.size === item.size &&
          !n.stale,
      );
    let pic = cached?.pic;
    if (!pic) {
      try {
        const file = await request('load', { item });
        item.digest = await digest(file);
        pic = URL.createObjectURL(file);
        const img = new Image();
        img.src = pic;
        await img.decode();
      } catch {
        if (pic) URL.revokeObjectURL(pic);
        skipped = true;
        continue;
      }
    }
    if (cached) item.digest = cached.item.digest;
    const source = sourceOf(name);
    const idx = next.findIndex((n) => n.name === source?.[1] && n.item.digest === source[2]);
    const parent = idx < 0 ? null : idx;
    let a = idx < 0 ? 388 : next[idx].a + 388,
      b = idx < 0 ? 0 : next[idx].b;
    const pos = old.positions?.[name];
    if (valid(pos)) [a, b] = pos;
    else
      while (next.some((n) => Math.abs(n.a - a) < 320 && Math.abs(n.b - b) < 260)) {
        b += 290;
        if (idx < 0 && b >= 870) {
          a += 388;
          b = 0;
        }
      }
    next.push({ name, pic, item, parent, a, b });
  }
  for (const node of nodes)
    if (!next.some((n) => n.pic === node.pic)) URL.revokeObjectURL(node.pic);
  // A pointer can go down while the list or image bytes are in flight.
  if (drag) {
    const { pointerId } = drag;
    drag = null;
    if (view.hasPointerCapture(pointerId)) view.releasePointerCapture(pointerId);
  }
  nodes = next;
  sel = nodes.findIndex((n) => n.name === (preferred || old.selected));
  if (sel < 0) sel = Math.max(0, nodes.length - 1);
  selected = true;
  $('empty').textContent = '导入参考图，或在对话中生成图片后刷新 .pi/images';
  $('empty').hidden = !!nodes.length;
  document.body.classList.toggle('loaded', !!nodes.length);
  draw();
  fit();
  if (preferred) saveSelection();
  if (skipped) notice('部分文件未显示，请检查文件名、大小、数量或读取权限');
}
const label = (i) => String(i + 1).padStart(2, '0'),
  esc = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
function fit() {
  if (side || !view.clientWidth) {
    return;
  }
  let l = Math.min(brief.a, ...nodes.map((n) => n.a)),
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
  world.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + z + ')';
  $('pct').textContent = Math.round(z * 100) + '%';
  view.style.backgroundPosition = x + 'px ' + y + 'px';
}
function zoom(k, a = view.clientWidth / 2, b = view.clientHeight / 2) {
  let v = Math.max(0.08, Math.min(4, z * k));
  x = a - ((a - x) * v) / z;
  y = b - ((b - y) * v) / z;
  z = v;
  transform();
}
let selected = true;
const colors = ['#3da2ff', '#4abaff', '#57d8ff', '#77efef', '#b1ffdf', '#fff1a3'];
function positionEdges() {
  const cards = world.querySelectorAll('.card');
  for (const edge of world.querySelectorAll('[data-edge]')) {
    const i = +edge.dataset.edge,
      n = nodes[i],
      p = nodes[n.parent];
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
      (wire === '折线'
        ? ' H' + (x + 32) + ' V' + v + ' H' + u
        : ' C' + (x + k) + ',' + y + ' ' + (u - k) + ',' + v + ' ' + u + ',' + v);
    edge.querySelectorAll('path').forEach((path) => path.setAttribute('d', d));
  }
}
function title(n) {
  if (/^ref-[a-f0-9-]{36}\./.test(n.name)) return '导入参考图';
  if (/^studio-[a-f0-9-]{36}/.test(n.name)) return '生成版本';
  return n.name;
}
function draw() {
  let paths = '',
    cards = '';
  nodes.forEach((n, i) => {
    if (nodes[n.parent] && wire !== '隐藏') {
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
  world.innerHTML =
    '<svg>' +
    paths +
    '</svg><div class=card data-i="-1" style="left:' +
    brief.a +
    'px;top:' +
    brief.b +
    'px"><div class=tag>☰ 创意简报</div><div class=brief contenteditable=plaintext-only >' +
    esc(copy) +
    '</div></div>' +
    cards;
  sync();
  positionEdges();
}
view.onpointerdown = (e) => {
  if (e.target.closest('button,.bar,.brief,#settings,#mapBox')) return;
  let card = !hand && e.target.closest('.card');
  drag = { pointerId: e.pointerId, id: card ? +card.dataset.i : null, a: e.clientX, b: e.clientY };
  if (!hand) {
    const next = card && drag.id >= 0;
    if (next !== selected || (next && sel !== drag.id)) {
      selected = !!next;
      if (next) sel = drag.id;
      draw();
    }
  }
  view.setPointerCapture(e.pointerId);
};
view.onpointermove = (e) => {
  if (!drag) return;
  let dx = e.clientX - drag.a,
    dy = e.clientY - drag.b;
  drag.a = e.clientX;
  drag.b = e.clientY;
  if (drag.id == null) {
    x += dx;
    y += dy;
    transform();
  } else {
    drag.moved = true;
    let n = drag.id < 0 ? brief : nodes[sel];
    n.a += dx / z;
    n.b += dy / z;
    let el = world.querySelector('[data-i="' + drag.id + '"]');
    el.style.left = n.a + 'px';
    el.style.top = n.b + 'px';
    positionEdges();
    mini();
  }
};
view.onlostpointercapture = () => {
  if (!drag || drag.id == null) {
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
function tool(v) {
  hand = v;
  moveTool.classList.toggle('active', v);
  selectTool.classList.toggle('active', !v);
}
function mini() {
  if (side || mapBox.hidden) return;
  let l = Math.min(-x / z, brief.a, ...nodes.map((n) => n.a)),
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
    let r = mapBox.getBoundingClientRect();
    x = view.clientWidth / 2 - z * (l + (w * (e.clientX - r.left)) / r.width);
    y = view.clientHeight / 2 - z * (t + (h * (e.clientY - r.top)) / r.height);
    transform();
  };
}
function sync() {
  $('count').textContent = nodes.length + ' 张图片';
  $('toggle').textContent = side ? '展开工作台' : '侧栏预览';
  document.body.classList.toggle('side', side);
  $('frame').hidden = !selected && !side;
  mini();
  if (!nodes.length) {
    $('choices').replaceChildren();
    $('hero').style.backgroundImage = '';
    return;
  }
  if (!side) return;
  const n = nodes[sel];
  $('hero').style.backgroundImage = 'url(' + n.pic + ')';
  $('caption').textContent = 'V' + label(sel) + ' · ' + title(n);
  $('choices').replaceChildren(
    ...nodes.map((node, i) => {
      const b = document.createElement('button'),
        img = new Image();
      img.src = node.pic;
      b.append(img, 'V' + label(i));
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
  fit();
}
function show(compare) {
  const n = nodes[sel];
  const other = compare
    ? (nodes[n.parent] ??
      nodes.find((node) => node.parent === sel) ??
      nodes[sel === 0 ? 1 : sel - 1])
    : null;
  if (compare && !other) {
    notice('请先导入或生成第二张图片');
    return;
  }
  const stage = $('stage'),
    img = new Image();
  img.src = n.pic;
  stage.replaceChildren(img);
  $('heading').textContent = other ? title(other) + ' / ' + title(n) : n.name;
  $('hint').textContent = other ? '拖动分割线对比版本' : '当前版本 V' + label(sel);
  if (other) {
    const left = new Image(),
      line = document.createElement('div'),
      slider = document.createElement('input');
    left.src = other.pic;
    line.id = 'line';
    slider.type = 'range';
    slider.setAttribute('aria-label', '对比分割线');
    slider.oninput = () => {
      line.style.left = slider.value + '%';
      left.style.clipPath = 'inset(0 ' + (100 - slider.value) + '% 0 0)';
    };
    stage.append(left, line, slider);
    slider.oninput();
  }
  $('modal').showModal();
}
async function draft(action) {
  const node = nodes[sel];
  const { item, name } = node || {};
  let result;
  try {
    result = await request(action, { item });
  } catch (e) {
    if (node) node.stale = true;
    throw e;
  }
  const { stem, text } = result;
  if (action === 'edit') {
    const old = remembered();
    store({
      parents: [
        [stem, name, item.digest],
        ...(Array.isArray(old.parents) ? old.parents : []),
      ].slice(0, 100),
    });
  }
  if (action === 'edit' || action === 'new') follow(stem);
  if (!text) {
    notice('已引用到当前对话，可继续补充要求');
    return;
  }
  $('heading').textContent = '复制到 Pi 对话';
  $('hint').textContent = '独立工作台未绑定对话，请在相同工作目录使用。';
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  $('stage').replaceChildren(area);
  $('modal').showModal();
  area.select();
}
// Only watch for requested stems. The composer can be left unsent.
const pending = new Map();
let watcher;
function follow(stem) {
  pending.set(stem, Date.now() + 300000);
  if (pending.size > 8) pending.delete(pending.keys().next().value);
  if (watcher) return;
  watcher = setInterval(async () => {
    for (const [id, end] of pending) if (Date.now() > end) pending.delete(id);
    if (!pending.size) {
      clearInterval(watcher);
      watcher = null;
      return;
    }
    if (
      busy ||
      document.hidden ||
      drag ||
      $('modal').open ||
      document.activeElement?.isContentEditable
    )
      return;
    await run(async () => {
      const listing = await request('list');
      const found = listing.items.filter((item) =>
        [...pending.keys()].some((stem) => item.name.startsWith(stem)),
      );
      if (!found.length) return;
      await refresh(found.at(-1).name, listing);
      for (const item of found)
        if (nodes.some((n) => n.name === item.name)) {
          for (const stem of pending.keys()) if (item.name.startsWith(stem)) pending.delete(stem);
        }
    });
  }, 8000);
}
$('new').onclick = () => run(() => draft('new'));
$('import').onclick = () => $('file').click();
$('file').onchange = () => {
  const file = $('file').files[0];
  $('file').value = '';
  if (!file) return;
  if (file.size > 12 * 1024 ** 2) {
    notice('图片不能超过 12 MiB');
    return;
  }
  run(async () => refresh(await request('import', { file })));
};
$('theme').onclick = () => {
  let root = document.documentElement;
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
};
$('refresh').onclick = () => run(() => refresh());
$('toggle').onclick = $('expand').onclick = switchMode;
$('close').onclick = () => $('modal').close();
$('out').onclick = () => zoom(0.85);
$('in').onclick = () => zoom(1.18);
$('fit').onclick = $('pct').onclick = $('canvas').onclick = fit;
selectTool.onclick = () => tool(false);
moveTool.onclick = () => tool(true);
$('grid').onchange = (e) => (view.style.backgroundImage = e.target.checked ? '' : 'none');
$('wire').onchange = (e) => {
  wire = e.target.value;
  draw();
};
$('map').onclick = () => {
  mapBox.hidden = !mapBox.hidden;
  mini();
};
$('options').onclick = () => ($('settings').hidden = !$('settings').hidden);
world.oninput = (e) => {
  copy = e.target.innerText.slice(0, 1000);
  store({ copy });
};
view.ondblclick = (e) => {
  // Pointer capture retargets clicks to the view while dragging.
  const card = document.elementFromPoint(e.clientX, e.clientY)?.closest('.card.sel .photo');
  if (card && world.contains(card)) show(false);
};
for (const button of document.querySelectorAll('[data-action]'))
  button.onclick = () => {
    if (!nodes.length) return;
    const action = button.dataset.action;
    if (action === 'preview' || action === 'compare') show(action === 'compare');
    else run(() => draft(action));
  };
window.onresize = fit;
sync();
run(() => refresh());
