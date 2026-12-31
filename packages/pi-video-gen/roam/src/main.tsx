import { words, inPane } from "./locale";
import { fps, shotAt, totalFrames } from "./timing";
import { Jobs, OutputReview, type Output } from "./Jobs";
import React, { useState, useRef, useEffect } from "react";
import { createRoot } from "react-dom/client";
import {
  ReactFlow,
  MiniMap,
  Background,
  Handle,
  Position,
  useNodesState,
  useReactFlow,
  ReactFlowProvider,
  useViewport,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  Play,
  Pause,
  Download,
  Sun,
  Moon,
  SunMoon,
  Save,
  Trash2,
  type LucideIcon,
  Plus,
  Minus,
  ArrowRight,
  Clapperboard,
  Image as Photo,
  Text,
  Film,
  Check,
  Map as MapIcon,
  Settings2,
  ChevronDown,
  Network,
  Import,
  MousePointer2,
  Hand,
  X,
  Scan,
  ArrowUp,
  ArrowDown,
  Expand,
  Layers,
  SkipBack,
  SkipForward,
  StepBack,
  StepForward,
  PanelRightOpen,
  PanelRightClose,
  MessageSquareQuote,
} from "lucide-react";
import { exportTimeline } from "./export";
import { edgeTypes, links, type WireMode } from "./Wires";
import Preview from "./Preview";
import "./style.css";

import type { Node, OnNodesChange } from "@xyflow/react";
import {
  load,
  url,
  importFile,
  isVideo,
  removeUnused,
  timeline,
  unknownDuration,
  type Reference,
  type View,
  type Shot,
  type Theme,
  type Engine,
} from "./project";
import { useMix, useSound, unlock, SoundTile, Mixer } from "./Audio";
import "./editor.css";
const pad = (n: number) => String(n).padStart(2, "0"),
  stamp = (t: number) => `${pad(Math.floor(t / 60))}:${pad(Math.floor(t) % 60)}.${Math.floor(t * 10) % 10}`;
const initial: Shot[] = [
  {
    title: words.waitTitle,
    pics: [2, 5, 6],
    note: words.waitNote,
  },
  {
    title: words.barrelTitle,
    pics: [0, 1, 3],
    note: words.barrelNote,
  },
  {
    title: words.shoreTitle,
    pics: [6, 3, 5],
    note: words.shoreNote,
  },
].map((s, i) => ({
  ...s,
  sources: [i === 0 ? "brief" : "ref"],
  id: i,
  pics: s.pics.map(url),
  take: 0,
}));
// Keep the stored reference kind independent of the display language.
const kindLabels = { 角色: words.character, 场景: words.scene, 道具: words.prop };
const wireLabels = { default: words.defaultWire, merge: words.mergeWire, avoid: words.avoidWire, hidden: words.hiddenWire };
const modes = [words.canvas, words.storyboard, words.review];
function layout(count: number, references: Reference[]): Node[] {
  return [
    { id: "brief", position: { x: 0, y: 95 } },
    { id: "ref", position: { x: 0, y: 316 } },
    { id: "out", position: { x: 724, y: 44 } },
    { id: "sound", position: { x: 724, y: 426 } },
    ...references.map(({ id }, i) => ({
      id,
      position: { x: 0, y: 550 + i * 200 },
    })),
    ...Array.from({ length: count }, (_, i) => ({
      id: String(i),
      position: { x: 345, y: i * 216 },
    })),
  ].map((n) => ({ ...n, type: "tile", data: {} }));
}
const labels: Record<string, string> = {
  brief: words.creativeBrief,
  ref: words.palette,
  out: words.composite,
  sound: words.soundDesign,
};
function describeNode(id: string, shots: Shot[], references: Reference[]) {
  const shot = shots[Number(id)];
  const ref = references.find((r) => r.id === id);
  if (ref) return kindLabels[ref.kind] + " · " + ref.name;
  if (!shot) return labels[id];
  const names = shot.sources?.map(
    (source) => labels[source] ?? references.find((r) => r.id === source)?.name,
  );
  return (
    words.shotSummary(Number(id) + 1, shot.take + 1, shot.title) +
    (names?.length ? words.references(names.filter((name): name is string => !!name)) : "")
  );
}
type Editor = {
  references: Reference[];
  addReference: (
    shot: Shot,
    file: File,
    kind: Reference["kind"],
  ) => Promise<void>;
  removeReference: (id: string) => void;
  importing: number | null;
  addTake: (shot: Shot, file: File) => Promise<void>;
  exporting: boolean;
  download: () => Promise<void>;
  shots: Shot[];
  engine: Engine;
  setEngine: (e: Engine) => void;
  mix: ReturnType<typeof useMix>;
  title: string;
  idx: number | null;
  choose: (i: number | null) => void;
  editShot: (i: number) => void;
  screen: (i: number, auto?: boolean) => void;
  brief: string;
  setBrief: (v: string) => void;
  move: (i: number, j: number) => void;
  patch: (id: number, obj: Partial<Shot>) => void;
  remove: (i: number) => void;
  append: () => void;
};
const Context = React.createContext<Editor | null>(null);
function useEditor() {
  const editor = React.useContext(Context);
  if (!editor) throw Error("Missing editor context");
  return editor;
}
function Media({ src, className }: { src: string; className?: string }) {
  return isVideo(src) ? (
    <video
      className={className}
      muted
      playsInline
      preload="metadata"
      src={src + "#t=0.01"}
    />
  ) : (
    <img className={className} src={src} alt="" />
  );
}
function Btn({
  icon: I,
  label,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  icon?: LucideIcon;
}) {
  return (
    <button title={label} aria-label={label} {...props}>
      {I && <I />}
      {children}
    </button>
  );
}
function Tile({ id }: { id: string }) {
  const {
      shots,
      references,
      editShot,
      screen,
      brief,
      setBrief,
      engine,
      mix,
      title,
    } = useEditor(),
    i = Number(id),
    s = shots[i],
    output = id === "out",
    ref = id === "ref",
    text = id === "brief",
    Icon = output ? Clapperboard : ref ? Photo : text ? Text : Film;
  const asset = references.find((r) => r.id === id);
  if (asset)
    return (
      <div className="tile ref">
        <label>
          <Photo />
          {kindLabels[asset.kind]} · {asset.name}
        </label>
        <Handle type="source" position={Position.Right} />
        <section>
          <Media className="asset" src={asset.src} />
        </section>
      </div>
    );
  if (id === "sound")
    return (
      <>
        <Handle type="source" position={Position.Top} style={{ top: 0 }} />
        <SoundTile mix={mix} open={() => screen(0, false)} />
      </>
    );
  return (
    <div className={"tile " + id}>
      <label>
        <Icon />
        {s
          ? words.shotTitle(pad(i + 1), s.title)
          : output
            ? words.composite
            : ref
              ? words.palette
              : words.creativeBrief}
        <small>
          {s
            ? `V${s.take + 1} / ${s.pics.length}`
            : output
              ? "16:9 · 30 FPS"
              : ""}
        </small>
      </label>
      {(s || output) && <Handle type="target" position={Position.Left} />}
      {output && (
        <Handle
          id="mix"
          type="target"
          position={Position.Bottom}
          style={{ top: "auto", bottom: 0 }}
        />
      )}
      {!output && <Handle type="source" position={Position.Right} />}
      {text ? (
        <section>
          <b>{title || words.untitled}</b>
          <textarea
            aria-label={words.creativeBrief}
            className="nodrag nowheel"
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
          />
        </section>
      ) : ref ? (
        <section>
          <div className="refs">
            <img src={url(5)} />
            <img src={url(3)} />
          </div>
          <div className="palette">
            {["#102b34", "#235760", "#84b6b5", "#e5dacf", "#f9b997"].map(
              (c) => (
                <i key={c} style={{ background: c }} />
              ),
            )}
          </div>
        </section>
      ) : (
        <section>
          <div
            className="poster"
            onDoubleClick={() => (s ? editShot(i) : screen(0))}
          >
            <Media src={s ? s.pics[s.take] : shots[0].pics[shots[0].take]} />
            {output && <strong>{title}</strong>}
            <Btn
              className="play nodrag"
              icon={Play}
              label={s ? words.playShot(i + 1) : words.playMovie}
              onClick={() => screen(s ? i : 0)}
            />
            <time>{stamp(totalFrames(timeline(s ? [s] : shots)) / fps)}</time>
            {s && (
              <Btn
                className="versions nodrag"
                icon={Layers}
                label={words.switchTake(i + 1)}
                onClick={() => editShot(i)}
              >
                {s.pics.length}
              </Btn>
            )}
          </div>
          {output && (
            <footer>
              <span className="dot" />
              {engine}
              <Btn
                className="nodrag"
                label={words.enterReview}
                onClick={() => screen(0, false)}
              >
                {words.enterReview} <ArrowRight />
              </Btn>
            </footer>
          )}
        </section>
      )}
    </div>
  );
}
const types = { tile: Tile };
function Board({
  nodes,
  onChange,
  view,
  save,
}: {
  nodes: Node[];
  onChange: OnNodesChange<Node>;
  view?: View;
  save: (v: View) => void;
}) {
  const [hand, set] = useState(false),
    { fitView, zoomIn, zoomOut, setNodes } = useReactFlow(),
    { zoom } = useViewport(),
    { shots, references, brief, title } = useEditor();
  useEffect(() => {
    let timer: number;
    function resize() {
      clearTimeout(timer);
      timer = window.setTimeout(
        () => void fitView({ padding: 0.12, maxZoom: 1.5 }),
        120,
      );
    }
    window.addEventListener("resize", resize);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("resize", resize);
    };
  }, [fitView]);
  const [map, showMap] = useState(false);
  const [wire, setWire] = useState<WireMode>("default");
  const [trackpad, setTrackpad] = useState(false);
  const [grid, setGrid] = useState(true);
  const focus = nodes.find((n) => n.selected)?.id;
  const edges = React.useMemo(
    () => links(shots, focus, wire, nodes),
    [shots, focus, wire, nodes],
  );
  useEffect(() => {
    function clear(e: KeyboardEvent) {
      if (e.key === "Escape")
        setNodes((old) => old.map((n) => ({ ...n, selected: false })));
    }
    window.addEventListener("keydown", clear);
    return () => window.removeEventListener("keydown", clear);
  }, [setNodes]);
  return (
    <>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        edgeTypes={edgeTypes}
        elementsSelectable={!hand}
        multiSelectionKeyCode={null}
        selectionKeyCode={null}
        panOnScroll={trackpad}
        zoomOnScroll={!trackpad}
        zoomOnDoubleClick={false}
        edgesFocusable={false}
        onNodesChange={onChange}
        nodeTypes={types}
        fitView={!view || view.width !== innerWidth}
        defaultViewport={view?.width === innerWidth ? view : undefined}
        onMoveEnd={(_, v) => save({ ...v, width: innerWidth })}
        fitViewOptions={{ padding: 0.12, maxZoom: 1.5 }}
        minZoom={0.06}
        maxZoom={3}
        nodesConnectable={false}
        nodesDraggable={!hand}
        deleteKeyCode={null}
      >
        {grid && <Background color="var(--grid)" gap={21} size={1} />}
        {map && (
          <MiniMap
            pannable
            zoomable
            position="top-right"
            style={{ width: 148, height: 96 }}
            nodeColor={(n) => (n.selected ? "#348bff" : "#909aa6")}
          />
        )}
      </ReactFlow>
      <div className="tools float">
        <Btn
          icon={MousePointer2}
          label={words.select}
          className={!hand ? "active" : ""}
          onClick={() => set(false)}
        />
        <Btn
          icon={Hand}
          label={words.pan}
          className={hand ? "active" : ""}
          onClick={() => set(true)}
        />
        <hr />
        <Btn
          icon={Scan}
          label={words.fit}
          onClick={() => fitView({ padding: 0.12, duration: 250 })}
        />
      </div>
      <div className="canvas-options float">
        <small>{words.nodeCount(nodes.length)}</small>
        <Btn
          icon={MapIcon}
          label={words.minimap}
          aria-pressed={map}
          onClick={() => showMap(!map)}
        />
        <details>
          <summary title={words.canvasSettings} aria-label={words.canvasSettings}>
            <Settings2 />
          </summary>
          <section>
            <label>
              {words.connections}
              <select
                aria-label={words.connections}
                value={wire}
                onChange={(e) => setWire(e.target.value as WireMode)}
              >
                {Object.entries(wireLabels).map(([m, label]) => (
                  <option key={m} value={m}>{label}</option>
                ))}
              </select>
            </label>
            <label>
              {words.trackpad}
              <input
                type="checkbox"
                checked={trackpad}
                onChange={(e) => setTrackpad(e.target.checked)}
              />
            </label>
            <label>
              {words.dotGrid}
              <input
                type="checkbox"
                checked={grid}
                onChange={(e) => setGrid(e.target.checked)}
              />
            </label>
          </section>
        </details>
      </div>
      {focus && inPane && (
        <Btn
          className="quote-node float"
          label={words.addToChat}
          icon={MessageSquareQuote}
          onClick={() => {
            window.parent.postMessage(
              {
                type: "pi-video:node",
                text: [
                  describeNode(focus, shots, references),
                  focus === "brief"
                    ? brief
                    : focus === "out"
                      ? title
                      : shots[Number(focus)]?.note,
                ]
                  .filter(Boolean)
                  .join(" · ")
                  .slice(0, 480),
              },
              location.origin,
            );
          }}
        >
          {words.addToChat}
        </Btn>
      )}
      <div className="zoom float">
        <Btn icon={Minus} label={words.zoomOut} onClick={() => zoomOut()} />
        {Math.round(zoom * 100)}%
        <Btn icon={Plus} label={words.zoomIn} onClick={() => zoomIn()} />
      </div>
    </>
  );
}
function Sources({ shot }: { shot: Shot }) {
  const { references, addReference, removeReference, patch, shots, importing } =
    useEditor();
  const [kind, setKind] = useState<Reference["kind"]>("角色");
  const sources = shot.sources ?? [];
  const input = useRef<HTMLInputElement>(null);
  return (
    <details className="sources">
      <summary>{words.referenceCount(sources.length)}</summary>
      {[
        { id: "brief", name: labels.brief },
        { id: "ref", name: labels.ref },
        ...references,
      ].map((r) => (
        <div key={r.id} className="row">
          <label>
            <input
              type="checkbox"
              checked={sources.includes(r.id)}
              onChange={(e) =>
                patch(shot.id, {
                  sources: e.target.checked
                    ? [...sources, r.id]
                    : sources.filter((id) => id !== r.id),
                })
              }
            />
            {"kind" in r ? kindLabels[r.kind] + " · " : ""}
            {r.name}
          </label>
          {"kind" in r && !shots.some((s) => s.sources?.includes(r.id)) && (
            <Btn
              label={words.removeReference(r.name)}
              icon={Trash2}
              onClick={() => removeReference(r.id)}
            />
          )}
        </div>
      ))}
      <div className="row">
        <select
          aria-label={words.referenceType}
          value={kind}
          onChange={(e) => setKind(e.target.value as Reference["kind"])}
        >
          {Object.entries(kindLabels).map(([value, label]) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>
        <Btn
          label={words.importReferenceFile}
          disabled={importing !== null || references.length >= 24}
          onClick={() => input.current?.click()}
        >
          {references.length >= 24 ? words.referenceLimit : words.addReference}
        </Btn>
        <input
          ref={input}
          aria-label={words.importReference}
          hidden
          type="file"
          disabled={importing !== null || references.length >= 24}
          accept="image/jpeg,image/png,image/webp,video/mp4,video/webm"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void addReference(shot, file, kind);
          }}
        />
      </div>
    </details>
  );
}
function Takes({ i }: { i: number }) {
  const { shots, patch, screen, remove, importing, addTake } = useEditor(),
    s = shots[i],
    busy = importing === s.id,
    input = useRef<HTMLInputElement>(null);
  return (
    <aside>
      <div className="row">
        <b>{words.shot(pad(i + 1))}</b>
      </div>
      <input
        className="shotName"
        aria-label={words.shotName}
        value={s.title}
        maxLength={24}
        onChange={(e) => patch(s.id, { title: e.target.value })}
      />
      <Media className="still" src={s.pics[s.take]} />
      <div className="row">
        {words.takes}
        <Btn
          icon={Import}
          label={words.importLocal}
          disabled={importing !== null || s.pics.length >= 12}
          onClick={() => input.current?.click()}
        >
          {busy ? words.reading : words.importMedia}
        </Btn>
      </div>
      <input
        hidden
        ref={input}
        aria-label={words.importTake}
        type="file"
        accept="image/jpeg,image/png,image/webp,video/mp4,video/webm"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void addTake(s, file);
        }}
      />
      <div className="takes">
        {s.pics.map((p, j) => (
          <button
            className={j === s.take ? "chosen" : ""}
            disabled={busy}
            key={j}
            onClick={() => patch(s.id, { take: j })}
          >
            <Media src={p} />
            <span>
              V{j + 1}{unknownDuration(p) && words.unknownDuration}
            </span>
            {j === s.take && <Check />}
          </button>
        ))}
      </div>
      <div className="row">
        <small>{stamp(totalFrames(timeline([s])) / fps)} {words.mutedPreview}</small>
        <Btn
          label={words.removeCurrentTake}
          disabled={busy || s.pics.length === 1}
          onClick={() =>
            patch(s.id, {
              pics: s.pics.filter((_, j) => j !== s.take),
              take: 0,
            })
          }
        >
          {words.removeTake}
        </Btn>
      </div>
      <Sources shot={s} />
      {words.cameraNotes}
      <textarea
        value={s.note}
        onChange={(e) => patch(s.id, { note: e.target.value })}
      />
      <Btn
        icon={Play}
        label={words.playHere}
        className="primary"
        onClick={() => screen(i)}
      >
        {words.playHere}
      </Btn>
      <Btn
        icon={Trash2}
        label={words.deleteShot}
        disabled={shots.length < 2 || busy}
        onClick={() => {
          if (confirm(words.confirmDeleteShot)) remove(i);
        }}
      >
        {words.deleteShot}
      </Btn>
    </aside>
  );
}
function Sheet() {
  const { shots, move, idx, choose, screen, append } = useEditor();
  const spans = timeline(shots);
  return (
    <div className="sheet">
      <article>
        <h2>
          {words.shots}{" "}
          <small>
            {words.shotCount(shots.length, stamp(totalFrames(spans) / fps))}
          </small>
          <Btn
            icon={Plus}
            label={words.addShot}
            disabled={shots.length >= 12}
            onClick={append}
          >
            {words.addShot}
          </Btn>
        </h2>
        {shots.map((s, i) => (
          <div
            key={s.id}
            className={"line " + (idx === i ? "selected" : "")}
            onClick={() => choose(i)}
          >
            <b>{pad(i + 1)}</b>
            <button
              onClick={(e) => {
                e.stopPropagation();
                screen(i);
              }}
            >
              <Media src={s.pics[s.take]} />
              <Play />
            </button>
            <div>
              <button
                type="button"
                className="shotSelect"
                aria-label={words.selectShot(pad(i + 1), s.title)}
                aria-pressed={idx === i}
                onClick={(e) => {
                  e.stopPropagation();
                  choose(i);
                }}
              >
                <b>{s.title}</b>
              </button>
              <p>{s.note}</p>
              <small>
                {stamp(spans[i].start / fps)} — {stamp((spans[i].start + spans[i].frames) / fps)}　 /　V{s.take + 1}
              </small>
            </div>
            <div>
              <Btn
                icon={ArrowUp}
                label={words.moveUp}
                disabled={!i}
                onClick={(e) => {
                  e.stopPropagation();
                  move(i, i - 1);
                }}
              />
              <Btn
                icon={ArrowDown}
                label={words.moveDown}
                disabled={i === shots.length - 1}
                onClick={(e) => {
                  e.stopPropagation();
                  move(i, i + 1);
                }}
              />
            </div>
          </div>
        ))}
      </article>
      <Takes key={idx} i={idx ?? 0} />
    </div>
  );
}


function Screening({
  jobName,
  review,
  reviewing,
  start,
  auto,
  compact,
}: {
  jobName: string;
  review: () => void;
  reviewing: boolean;
  start: number;
  auto: boolean;
  compact: boolean;
}) {
  const {
      shots,
      engine,
      setEngine,
      mix,
      title,
      importing,
      exporting,
      download,
    } = useEditor(),
    movie = React.useMemo(() => timeline(shots), [shots]),
    frames = totalFrames(movie),
    seconds = frames / fps,
    [t, time] = useState(start),
    [playing, play] = useState(auto),
    [running, setRunning] = useState(false),
    [fallback, setFallback] = useState(false),
    [ready, setReady] = useState(false),
    [seeking, setSeeking] = useState(false),
    stage = useRef<HTMLDivElement>(null),
    frame = Math.min(Math.round(t * fps), frames - 1),
    at = shotAt(movie, frame),
    jump = (v: number) => {
      play(false);
      const target = Math.min(Math.round(v * fps), frames - 1) / fps;
      if (target === t) {
        if (!seeking) setSeeking(false);
        return;
      }
      setSeeking(true);
      time(target);
    };
  // A pending import can replace a take after review has already opened.
  React.useLayoutEffect(() => {
    time((current) => Math.min(current, (frames - 1) / fps));
  }, [frames]);
  function step(delta: number) {
    const last = frames - 1;
    const next = Math.max(0, Math.min(last, frame + delta));
    if (next === frame) play(false);
    else jump(next / fps);
  }
  useEffect(() => {
    if (reviewing) play(false);
  }, [reviewing]);
  useSound(mix.tracks, t, playing && running && !reviewing, seconds);
  function togglePlayback() {
    if (fallback) return;
    if (!playing) {
      unlock();
      if (t >= seconds - 1 / fps) {
        setSeeking(true);
        time(0);
      }
    }
    play(!playing);
  }
  useEffect(() => {
    if (window.parent === window) return;
    const pause = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== location.origin)
        return;
      if (event.data?.type === "pi-video:pause") play(false);
    };
    window.addEventListener("message", pause);
    return () => window.removeEventListener("message", pause);
  }, []);
  const keyActions = useRef({ step, togglePlayback });
  React.useLayoutEffect(() => {
    keyActions.current = { step, togglePlayback };
  });
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.altKey || e.metaKey || e.ctrlKey || e.defaultPrevented) return;
      if (
        e.target instanceof HTMLElement &&
        e.target.matches("select, textarea, [contenteditable], input:not(.playhead)")
      )
        return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        keyActions.current.step(
          (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? fps : 1),
        );
        return;
      }
      if (
        e.code === "Space" &&
        !(e.target instanceof HTMLButtonElement) &&
        !e.repeat
      ) {
        e.preventDefault();
        keyActions.current.togglePlayback();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  return (
    <div className="review" ref={stage}>
      <div className="stage">
        <div>
          {jobName && (
            <button className="viewOutput" onClick={review} aria-label={words.viewRender}>
              {fallback ? words.failedPreview : words.storyboardPreview} <ArrowRight size={14} />
            </button>
          )}
          <Preview
            key={engine}
            title={title}
            engine={engine}
            shots={movie}
            time={t}
            playing={playing && !seeking && !reviewing}
            onTime={time}
            onReady={setReady}
            onSeeking={setSeeking}
            onRunning={setRunning}
            onFallback={setFallback}
            onPlaying={play}
          />
        </div>
      </div>
      <div className="transport">
        {compact && (
          <span className="activeShot">
            {pad(at + 1)} · {shots[at].title}
          </span>
        )}
        <code>
          {stamp(t)} <small>/ {stamp(seconds)}</small>
          <small
            className="frameCount"
            title={words.seekHint}
          >
            F{frame + 1} / {frames}
          </small>
        </code>
        <div>
          <Btn
            icon={SkipBack}
            label={words.previousShot}
            onClick={() => jump(movie[Math.max(0, at - 1)].start / fps)}
          />
          <Btn
            icon={StepBack}
            label={words.previousFrame}
            disabled={frame === 0}
            onClick={() => step(-1)}
          />
          <Btn
            icon={playing ? Pause : Play}
            className="playToggle"
            disabled={fallback}
            label={playing ? words.pause : words.play}
            onClick={togglePlayback}
          />
          <Btn
            icon={StepForward}
            label={words.nextFrame}
            disabled={frame === frames - 1}
            onClick={() => step(1)}
          />
          <Btn
            icon={SkipForward}
            label={words.nextShot}
            onClick={() => jump(movie[Math.min(shots.length - 1, at + 1)].start / fps)}
          />
        </div>
        <section className="outputActions">
          <label className="enginePicker" title={words.engineTitle(engine)}>
            <span>{engine}</span>
            <ChevronDown />
            <Settings2 />
            <select
              aria-label={words.engine}
              value={engine}
              onChange={(e) => {
                play(false);
                setEngine(e.target.value as Engine);
              }}
            >
              <option>HyperFrames</option>
              <option>Remotion</option>
            </select>
          </label>
          {compact ? (
            <Btn
              icon={MessageSquareQuote}
              label={words.addToChat}
              disabled={fallback || !ready || seeking}
              onClick={() => {
                play(false);
                window.parent.postMessage(
                  {
                    type: "pi-video:quote",
                    jobName,
                    shot: at + 1,
                    take: shots[at].take + 1,
                    frame: frame + 1,
                  },
                  location.origin,
                );
              }}
            />
          ) : (
            <Btn
              icon={Download}
              label={words.downloadPackage}
              disabled={exporting || importing !== null || mix.pending}
              onClick={() => {
                play(false);
                void download();
              }}
            >
              {exporting ? words.packing : words.exportPackage}
            </Btn>
          )}
          <Btn
            icon={Expand}
            label={words.fullscreen}
            onClick={() =>
              document.fullscreenElement
                ? document.exitFullscreen()
                : stage.current?.requestFullscreen()
            }
          />
        </section>
      </div>
      <div className="edit">
        <div className="track" data-summary={words.videoSummary(shots.length)}>
          <input
            aria-label={words.timeline}
            className="playhead"
            type="range"
            min="0"
            max={seconds - 1 / fps}
            step="0.001"
            value={t}
            onChange={(e) => jump(+e.target.value)}
          />
          <i style={{ left: (t / seconds) * 100 + "%" }} />
          {shots.map((s, i) => (
            <button
              key={i}
              className={at === i ? "chosen" : ""}
              onClick={() => jump(movie[i].start / fps)}
              style={{
                flex: movie[i].frames,
                backgroundImage: movie[i].video ? undefined : `url(${movie[i].url})`,
              }}
            >
              {isVideo(s.pics[s.take]) && <Media src={s.pics[s.take]} />}
              <span>
                {pad(i + 1)}　{s.title}
              </span>
            </button>
          ))}
        </div>
        <Mixer count={shots.length} seconds={seconds} mix={mix} jump={jump} time={t} />
      </div>
    </div>
  );
}
function ThemeButton() {
  const [theme, set] = useState<Theme>(() => {
    const value = localStorage.getItem("video-theme");
    return value === "light" || value === "dark" ? value : "system";
  });
  React.useLayoutEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const update = () => {
      document.documentElement.dataset.theme =
        theme === "system" ? (media.matches ? "dark" : "light") : theme;
    };
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [theme]);
  const next = ({ system: "light", light: "dark", dark: "system" } as const)[
    theme
  ];
  return (
    <Btn
      icon={{ light: Sun, dark: Moon, system: SunMoon }[theme]}
      className="themeButton"
      label={
        {
          system: words.systemTheme,
          light: words.lightTheme,
          dark: words.darkTheme,
        }[theme]
      }
      onClick={() => {
        localStorage.setItem("video-theme", next);
        set(next);
      }}
    />
  );
}
function App({
  close,
  drafts,
  job,
  jobName,
  scope,
  project,
  save,
  snapshotCheck,
}: Awaited<ReturnType<typeof load>>) {
  useEffect(() => close, [close]);
  const mix = useMix(project?.mix);
  const [output, review] = useState<Output | null>(null);
  const [compact, setCompact] = useState(inPane),
    [mode, setMode] = useState(inPane ? 2 : 0),
    [references, setReferences] = useState<Reference[]>(
      project?.references ?? [],
    ),
    [shots, setShots] = useState(project?.shots ?? initial),
    [idx, choose] = useState<number | null>(null),
    [engine, setEngine] = useState<Engine>(project?.engine ?? "HyperFrames"),
    [brief, setBrief] = useState(
      project?.brief ??
        words.sampleBrief,
    ),
    [title, setTitle] = useState(project?.title ?? "TIDAL"),
    [start, cue] = useState<[number, boolean]>([0, false]),
    [view, setView] = useState<View | undefined>(project?.view),
    [nodes, setNodes, onChange] = useNodesState<Node>(
      layout(shots.length, references).map((n) => ({
        ...n,
        position: project?.positions[n.id] ?? n.position,
      })),
    ),
    [saving, setSaving] = useState(false),
    [importing, setImporting] = useState<number | null>(null),
    [exporting, setExporting] = useState(false),
    [status, message] = useState("");
  const operation = useRef<AbortController | null>(null);
  React.useLayoutEffect(
    () => () => {
      if (!operation.current) return;
      operation.current.abort();
      message(words.exportCancelled);
    },
    [mode, compact],
  );
  async function download() {
    if (operation.current || importing !== null || mix.pending) return;
    const controller = new AbortController();
    operation.current = controller;
    setExporting(true);
    const { signal } = controller;
    const timer = setTimeout(() => {
      controller.abort();
      message(words.exportTimeout);
    }, 60000);
    try {
      const checkSnapshot = snapshotCheck();
      const isCurrent = async () => {
        const state = await checkSnapshot();
        if (state === "external")
          throw Error(words.staleExport);
        if (state === "local")
          throw Error(words.changedExport);
        return true;
      };
      if (!(await isCurrent())) return;
      await exportTimeline(title, shots, mix.tracks, signal, isCurrent);
      if (!signal.aborted)
        message(words.downloadRequested);
    } catch (error) {
      if (!signal.aborted)
        message(error instanceof Error ? error.message : words.exportFailed);
    } finally {
      clearTimeout(timer);
      operation.current = null;
      setExporting(false);
    }
  }
  async function addReference(shot: Shot, file: File, kind: Reference["kind"]) {
    if (importing !== null || references.length >= 24) return;
    setImporting(shot.id);
    try {
      const src = await importFile(file);
      const id = crypto.randomUUID();
      const ref = { id, kind, name: file.name.slice(0, 32), src };
      setReferences((old) => [...old, ref]);
      setShots((old) =>
        old.map((s) =>
          s.id === shot.id ? { ...s, sources: [...(s.sources ?? []), id] } : s,
        ),
      );
      setNodes((old) => [
        ...old,
        {
          id,
          type: "tile",
          data: {},
          position: {
            x: 0,
            y: Math.max(
              550,
              ...old
                .filter((n) => n.position.x < 280)
                .map((n) => n.position.y + 220),
            ),
          },
        },
      ]);
      setView(undefined);
    } catch (error) {
      message(error instanceof Error ? error.message : words.importFailed);
    } finally {
      setImporting(null);
    }
  }
  function removeReference(id: string) {
    setReferences((old) => old.filter((r) => r.id !== id));
    setNodes((old) => old.filter((n) => n.id !== id));
  }
  async function addTake(shot: Shot, file: File) {
    if (importing !== null || shot.pics.length >= 12) return;
    setImporting(shot.id);
    try {
      const src = await importFile(file);
      setShots((old) =>
        old.map((s) =>
          s.id === shot.id
            ? { ...s, pics: [...s.pics, src], take: s.pics.length }
            : s,
        ),
      );
    } catch (error) {
      message(error instanceof Error ? error.message : words.importFailed);
    } finally {
      setImporting(null);
    }
  }
  const positions = Object.fromEntries(nodes.map((n) => [n.id, n.position]));
  const version = useRef(0);
  useEffect(() => {
    version.current++;
    message("");
  }, [
    brief,
    title,
    engine,
    shots,
    references,
    mix.saved,
    view,
    JSON.stringify(positions),
  ]);
  async function store() {
    if (saving || importing !== null || mix.pending) return;
    setSaving(true);
    const v = version.current;
    try {
      await save({
        brief,
        title,
        engine,
        shots,
        references,
        mix: mix.saved,
        view,
        positions,
      });
      if (version.current === v) message(words.saved);
    } catch (error) {
      message((error as Error).message);
    } finally {
      setSaving(false);
    }
  }
  function go(m: number) {
    setMode(m);
    choose(m === 1 ? (idx ?? 0) : null);
    cue([0, false]);
  }
  function screen(i: number, auto = true) {
    if (auto) unlock();
    go(2);
    cue([timeline(shots)[i].start / fps, auto]);
  }
  function move(i: number, j: number) {
    const next = [...shots];
    next.splice(j, 0, ...next.splice(i, 1));
    resize(next, j);
  }
  function patch(id: number, changes: Partial<Shot>) {
    setShots((old) => old.map((s) => (s.id === id ? { ...s, ...changes } : s)));
  }
  function resize(next: Shot[], index: number) {
    setShots(next);
    // Stored node keys are filmstrip slots. Carry each shot's coordinates with it.
    const previous = new Map(shots.map((s, i) => [s.id, positions[String(i)]]));
    const bottom = Math.max(-216, ...Array.from(previous.values(), (p) => p.y));
    setNodes(
      layout(next.length, references).map((n) => {
        const shot = next[Number(n.id)];
        const position = shot
          ? (previous.get(shot.id) ?? { x: 345, y: bottom + 216 })
          : positions[n.id];
        return { ...n, position };
      }),
    );
    if (next.length !== shots.length) setView(undefined);
    choose(index);
  }
  function append() {
    const i = shots.length;
    resize(
      [
        ...shots,
        {
          id: Date.now(),
          sources: [],
          title: words.newShot(pad(i + 1)),
          note: "",
          pics: [url(5)],
          take: 0,
        },
      ],
      i,
    );
  }
  function remove(i: number) {
    resize(
      shots.filter((_, j) => j !== i),
      Math.min(i, shots.length - 2),
    );
  }
  useEffect(() => {
    if (importing === null) removeUnused(shots, references);
  }, [shots, references, importing]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void store();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  return (
    <Context.Provider
      value={{
        importing,
        addTake,
        references,
        addReference,
        removeReference,
        exporting,
        download,
        mix,
        shots,
        idx,
        choose,
        editShot(i) {
          setMode(1);
          choose(i);
        },
        patch,
        move,
        engine,
        setEngine,
        screen,
        brief,
        setBrief,
        title,
        append,
        remove,
      }}
    >
      <header className={compact ? "paneHeader" : undefined}>
        {compact ? (
          <strong title={title}>{title || words.videoPreview}</strong>
        ) : (
          <>
            <div className="brand">
              <i />
              Pi Video
            </div>
            <span className="divider" />
            <input
              className="projectName"
              placeholder={words.titleText}
              aria-label={words.titleText}
              maxLength={28}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <nav>
              {modes.map((m, i) => (
                <Btn
                  key={m}
                  label={m}
                  aria-current={mode === i ? "page" : undefined}
                  className={mode === i ? "active" : ""}
                  onClick={() => go(i)}
                >
                  {m}
                </Btn>
              ))}
            </nav>
          </>
        )}
        <div className="right">
          {window.parent !== window && (
            <Jobs
              drafts={drafts}
              current={job}
              disabled={saving || importing !== null || exporting || mix.pending}
              open={openProject}
              review={review}
            />
          )}
          <ThemeButton />
          <Btn
            icon={Save}
            label={words.saveLocally}
            disabled={saving || importing !== null || mix.pending}
            onClick={store}
          >
            {saving ? words.saving : words.save}
          </Btn>
          {inPane ? (
            <Btn
              icon={compact ? PanelRightOpen : PanelRightClose}
              label={compact ? words.openStudio : words.backToPreview}
              className="primary paneToggle"
              onClick={() => {
                if (mode !== 2) go(2);
                setCompact(!compact);
              }}
            >
              {compact ? words.openStudio : words.backToPreview}
            </Btn>
          ) : (
            <Btn
              icon={mode === 2 ? Network : Play}
              label={mode === 2 ? words.backToCanvas : words.previewFilm}
              className="primary"
              onClick={() => (mode === 2 ? go(0) : screen(0))}
            >
              {mode === 2 ? words.backToCanvas : words.previewFilm}
            </Btn>
          )}
        </div>
      </header>
      {status && (
        <button role="status" className="notice" onClick={() => message("")}>
          {status}
          <X />
        </button>
      )}
      <main className={compact ? "panePreview" : undefined}>
        {!mode ? (
          <>
            <ReactFlowProvider>
              <Board
                nodes={nodes}
                onChange={onChange}
                view={view}
                save={setView}
              />
            </ReactFlowProvider>
          </>
        ) : mode === 1 ? (
          <Sheet />
        ) : (
          <Screening
            jobName={jobName}
            review={() => review({ name: jobName, scope })}
            reviewing={!!output}
            start={start[0]}
            auto={start[1]}
            compact={compact}
          />
        )}
        {output && <OutputReview target={output} close={() => review(null)} />}
      </main>
    </Context.Provider>
  );
}
const root = createRoot(document.querySelector("#root")!);
function openProject(session: Awaited<ReturnType<typeof load>>) {
  root.render(<App key={session.job} {...session} />);
}
load()
  .then(openProject)
  .catch(() =>
    root.render(
      <p role="alert">
        {words.storageUnavailable}
      </p>,
    ),
  );
