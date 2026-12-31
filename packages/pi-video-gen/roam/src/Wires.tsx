import {
  BaseEdge,
  getBezierPath,
  type Edge,
  type EdgeProps,
  type Node,
} from "@xyflow/react";
import type { Shot } from "./project";

export type WireMode = "default" | "merge" | "avoid" | "hidden";
type Point = { x: number; y: number };

// Route on a grid of clear lanes just outside the measured node bounds.
function lanes(nodes: Node[]) {
  const boxes = nodes.map(({ position: { x, y }, measured }) => ({
    l: x - 10,
    r: x + (measured?.width ?? 0) + 10,
    t: y - 10,
    b: y + (measured?.height ?? 0) + 10,
  }));
  return (a: Point, b: Point) => {
    const sorted = (ns: number[]) =>
      Array.from(new Set(ns)).sort((x, y) => x - y);
    const xs = sorted([a.x, b.x, ...boxes.flatMap((o) => [o.l, o.r])]);
    const ys = sorted([a.y, b.y, ...boxes.flatMap((o) => [o.t, o.b])]);
    const w = xs.length;
    const index = (p: Point) => ys.indexOf(p.y) * w + xs.indexOf(p.x);
    const start = index(a),
      end = index(b);
    const queue = [start],
      prev = new Map([[start, start]]);
    for (let i = 0; i < queue.length && !prev.has(end); i++) {
      const n = queue[i],
        x = n % w,
        y = Math.floor(n / w);
      for (const [u, v] of [
        [x + 1, y],
        [x - 1, y],
        [x, y + 1],
        [x, y - 1],
      ]) {
        const next = v * w + u;
        if (xs[u] === undefined || ys[v] === undefined || prev.has(next))
          continue;
        if (
          boxes.some(
            (o) =>
              Math.max(xs[x], xs[u]) > o.l &&
              Math.min(xs[x], xs[u]) < o.r &&
              Math.max(ys[y], ys[v]) > o.t &&
              Math.min(ys[y], ys[v]) < o.b,
          )
        )
          continue;
        prev.set(next, n);
        queue.push(next);
      }
    }
    if (!prev.has(end)) return "";
    const points = [];
    for (let n = end; n !== start; n = prev.get(n)!)
      points.push([xs[n % w], ys[Math.floor(n / w)]]);
    return [[a.x, a.y], ...points.reverse()]
      .map((p) => "L" + p.join(","))
      .join(" ");
  };
}

function Wire(
  props: EdgeProps<
    Edge<{ active: boolean; mode: WireMode; route?: ReturnType<typeof lanes> }>
  >,
) {
  const { sourceX: x, sourceY: y, targetX: u, targetY: v, data } = props;
  let [path] = getBezierPath(props);
  if (props.source === "sound") path = `M${x},${y} L${u},${v}`;
  else if (data?.mode === "merge") {
    const m = props.target === "out" ? u - 32 : x + 32;
    path = `M${x},${y} H${m} V${v} H${u}`;
  } else if (data?.route) {
    const via = data.route({ x: x + 18, y }, { x: u - 18, y: v });
    if (via) path = `M${x},${y} ${via} L${u},${v}`;
  }
  return (
    <>
      <BaseEdge
        path={path}
        style={{
          stroke: data?.active
            ? "#2787ff"
            : props.source === "sound"
              ? "#6cd9bc"
              : "var(--wire)",
          strokeWidth: data?.active ? 2 : 1,
        }}
      />
      {data?.active && (
        <g
          className="shot-flow"
          fill="none"
          strokeWidth={2.5}
          strokeLinecap="round"
          pointerEvents="none"
        >
          {[
            "#3da2ff",
            "#4abaff",
            "#57d8ff",
            "#77efef",
            "#b1ffdf",
            "#fff1a3",
          ].map((stroke, i) => {
            const length = 36 - i * 6;
            return (
              <path
                key={stroke}
                d={path}
                stroke={stroke}
                strokeDasharray={`${length} ${190 - length}`}
                style={{ animationDelay: `${-54 * i}ms` }}
              />
            );
          })}
        </g>
      )}
    </>
  );
}
export const edgeTypes = { wire: Wire };
export function links(
  shots: Shot[],
  focus: string | undefined,
  mode: WireMode,
  nodes: Node[],
): Edge[] {
  if (mode === "hidden") return [];
  const route = mode === "avoid" ? lanes(nodes) : undefined;
  const edges: Edge[] = [];
  function connect(source: string, target: string) {
    edges.push({
      id: source + ":" + target,
      source,
      target,
      targetHandle: source === "sound" ? "mix" : undefined,
      type: "wire",
      selectable: false,
      data: { active: source === focus || target === focus, mode, route },
    });
  }
  shots.forEach((shot, i) => {
    shot.sources?.forEach((id) => connect(id, String(i)));
    connect(String(i), "out");
  });
  connect("sound", "out");
  return edges;
}
