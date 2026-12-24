import { assertSafeId, type RenderJobManifest } from '../jobs/store.js';
import type { RenderInput, RenderShotInput } from '../render.js';
import type { TimelineSpec } from '../timeline.js';
import type { PromptCharacter, ReferenceAsset, ShotPrompt } from '../types.js';

/**
 * Studio workflow canvas document (`workflow.canvas.json`).
 *
 * Strictly layered above pi-video-gen's immutable `render-input.json` and
 * `manifest.json` contracts:
 * - Visual layout, review pins, draft prompt edits, and HyperFrames/Remotion
 *   live-preview bindings live in `StudioCanvasDocument`.
 * - Executing a canvas compiles it into a standard `RenderInput` placed in a
 *   fresh immutable job directory under `.video-gen/`, reusing completed shots
 *   by `videoPath` so finished clips are never re-billed.
 */

export type StudioNodeType =
  | 'prompt'
  | 'image'
  | 'video'
  | 'hyperframes'
  | 'remotion'
  | 'audio'
  | 'master';

export type StudioShotStatus =
  | 'draft'
  | 'pending'
  | 'submitted'
  | 'done'
  | 'failed'
  | 'polling_stopped'
  | 'ambiguous'
  | 'local';

export type StudioPort = {
  id: string;
  y: number;
};

export type StudioReviewPin = {
  num: number;
  x: number;
  y: number;
  timeSec: number;
  author: string;
  note: string;
};

export type StudioNode = {
  id: string;
  type: StudioNodeType;
  category: string;
  meta: string;
  x: number;
  y: number;
  w: number;
  h: number;
  inputs: StudioPort[];
  outputs: StudioPort[];

  // Prompt node fields
  heading?: string | undefined;
  style?: string | undefined;
  consistency?: string | undefined;
  negative?: string | undefined;
  characters?: PromptCharacter[] | undefined;
  copy?: string | undefined;
  tags?: string[] | undefined;

  // Image / reference frame node fields
  imagePath?: string | undefined;
  caption?: string | undefined;

  // Video shot node fields
  shotId?: string | undefined;
  sourceJobId?: string | undefined;
  resumePending?: boolean | undefined;
  status?: StudioShotStatus | undefined;
  taskId?: string | undefined;
  videoPath?: string | undefined;
  firstFramePath?: string | undefined;
  lastFramePath?: string | undefined;
  referenceAssets?: ReferenceAsset[] | undefined;
  reuseExisting?: boolean | undefined;
  durationSec?: number | undefined;
  camera?: string | undefined;
  prompt?: ShotPrompt | undefined;
  error?: string | undefined;

  // HyperFrames / Remotion live preview & assembly fields
  projectDir?: string | undefined;
  entryPoint?: string | undefined;
  compositionId?: string | undefined;
  previewUrl?: string | undefined;
  shotTimesSec?: Record<string, number> | undefined;
  assets?: Record<string, string> | undefined;
  inputProps?: Record<string, unknown> | undefined;

  // Audio track node fields
  audioPath?: string | undefined;
  ttsLine?: string | undefined;

  // Master cut node fields
  finalVideoPath?: string | undefined;
  pins?: StudioReviewPin[] | undefined;
};

export type StudioEdge = {
  from: string;
  fromPort: string;
  to: string;
  toPort: string;
};

export type StudioCanvasDocument = {
  version: 1;
  title: string;
  aspectRatio: string;
  jobId?: string | undefined;
  theme?: 'flora' | 'weave' | undefined;
  updatedAt: string;
  timelineAssembly?: TimelineSpec | undefined;
  nodes: StudioNode[];
  edges: StudioEdge[];
};

export type CompileCanvasResult = {
  spec: RenderInput;
  warnings: string[];
};

const VALID_NODE_TYPES = new Set<StudioNodeType>([
  'prompt',
  'image',
  'video',
  'hyperframes',
  'remotion',
  'audio',
  'master',
]);

export function validateCanvasDocument(raw: unknown): StudioCanvasDocument {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Canvas document must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new Error('Unsupported canvas document version (expected 1).');
  }
  if (!Array.isArray(obj.nodes) || !Array.isArray(obj.edges)) {
    throw new Error('Canvas document requires nodes and edges arrays.');
  }
  const seenIds = new Set<string>();
  const nodes: StudioNode[] = [];
  for (const item of obj.nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each canvas node must be an object.');
    }
    const n = item as Record<string, unknown>;
    if (typeof n.id !== 'string' || !n.id.trim()) {
      throw new Error('Each canvas node requires a non-empty string id.');
    }
    if (seenIds.has(n.id)) {
      throw new Error(`Duplicate canvas node id "${n.id}".`);
    }
    seenIds.add(n.id);
    if (typeof n.type !== 'string' || !VALID_NODE_TYPES.has(n.type as StudioNodeType)) {
      throw new Error(`Invalid canvas node type "${String(n.type)}".`);
    }
    if (
      typeof n.x !== 'number' ||
      !Number.isFinite(n.x) ||
      typeof n.y !== 'number' ||
      !Number.isFinite(n.y) ||
      typeof n.w !== 'number' ||
      !Number.isFinite(n.w) ||
      typeof n.h !== 'number' ||
      !Number.isFinite(n.h)
    ) {
      throw new Error(`Node "${n.id}" has invalid numeric geometry.`);
    }
    const validatePorts = (rawPorts: unknown, field: string): StudioPort[] => {
      if (rawPorts === undefined) return [];
      if (!Array.isArray(rawPorts)) {
        throw new Error(`Node "${n.id}" ${field} must be an array.`);
      }
      const out: StudioPort[] = [];
      for (const itemPort of rawPorts) {
        if (!itemPort || typeof itemPort !== 'object' || Array.isArray(itemPort)) {
          throw new Error(`Node "${n.id}" ${field} contains an invalid port.`);
        }
        const p = itemPort as Record<string, unknown>;
        if (
          typeof p.id !== 'string' ||
          !p.id.trim() ||
          typeof p.y !== 'number' ||
          !Number.isFinite(p.y)
        ) {
          throw new Error(`Node "${n.id}" ${field} contains a malformed port.`);
        }
        out.push({ id: p.id, y: p.y });
      }
      return out;
    };

    const validatedInputs = validatePorts(n.inputs, 'inputs');
    const validatedOutputs = validatePorts(n.outputs, 'outputs');

    if (n.tags !== undefined) {
      if (!Array.isArray(n.tags) || !n.tags.every((t) => typeof t === 'string')) {
        throw new Error(`Node "${n.id}" tags must be an array of strings.`);
      }
    }
    if (n.prompt !== undefined) {
      if (!n.prompt || typeof n.prompt !== 'object' || Array.isArray(n.prompt)) {
        throw new Error(`Node "${n.id}" prompt must be an object.`);
      }
      const pr = n.prompt as Record<string, unknown>;
      for (const key of ['scene', 'visuals', 'action', 'effects', 'audio']) {
        if (pr[key] !== undefined && typeof pr[key] !== 'string') {
          throw new Error(`Node "${n.id}" prompt.${key} must be a string.`);
        }
      }
      if (
        pr.visibleCharacters !== undefined &&
        (!Array.isArray(pr.visibleCharacters) ||
          !pr.visibleCharacters.every((c) => typeof c === 'string'))
      ) {
        throw new Error(`Node "${n.id}" prompt.visibleCharacters must be an array of strings.`);
      }
    }
    if (n.characters !== undefined) {
      if (!Array.isArray(n.characters)) {
        throw new Error(`Node "${n.id}" characters must be an array.`);
      }
      for (const ch of n.characters) {
        if (!ch || typeof ch !== 'object' || Array.isArray(ch)) {
          throw new Error(`Node "${n.id}" characters contains an invalid entry.`);
        }
        const c = ch as Record<string, unknown>;
        if (typeof c.id !== 'string' || !c.id.trim() || typeof c.description !== 'string') {
          throw new Error(`Node "${n.id}" character requires non-empty id and string description.`);
        }
      }
    }
    if (n.referenceAssets !== undefined) {
      if (!Array.isArray(n.referenceAssets)) {
        throw new Error(`Node "${n.id}" referenceAssets must be an array.`);
      }
      for (const asset of n.referenceAssets) {
        if (!asset || typeof asset !== 'object' || Array.isArray(asset)) {
          throw new Error(`Node "${n.id}" referenceAssets contains an invalid entry.`);
        }
        const a = asset as Record<string, unknown>;
        if (
          (a.modality !== 'image' && a.modality !== 'video' && a.modality !== 'audio') ||
          typeof a.assetId !== 'string' ||
          !a.assetId.trim()
        ) {
          throw new Error(
            `Node "${n.id}" referenceAssets entry requires modality ("image"|"video"|"audio") and non-empty assetId.`,
          );
        }
      }
    }
    if (n.assets !== undefined) {
      if (!n.assets || typeof n.assets !== 'object' || Array.isArray(n.assets)) {
        throw new Error(`Node "${n.id}" assets must be a record of string paths.`);
      }
      for (const [k, v] of Object.entries(n.assets as Record<string, unknown>)) {
        if (typeof k !== 'string' || typeof v !== 'string') {
          throw new Error(`Node "${n.id}" assets entries must map string keys to string paths.`);
        }
      }
    }
    for (const strField of [
      'category',
      'meta',
      'heading',
      'style',
      'consistency',
      'negative',
      'copy',
      'imagePath',
      'caption',
      'shotId',
      'sourceJobId',
      'taskId',
      'videoPath',
      'firstFramePath',
      'lastFramePath',
      'camera',
      'error',
      'projectDir',
      'entryPoint',
      'compositionId',
      'previewUrl',
      'audioPath',
      'ttsLine',
      'finalVideoPath',
    ]) {
      if (n[strField] !== undefined && typeof n[strField] !== 'string') {
        throw new Error(`Node "${n.id}" field "${strField}" must be a string.`);
      }
    }
    if (
      n.durationSec !== undefined &&
      (typeof n.durationSec !== 'number' || !Number.isFinite(n.durationSec) || n.durationSec <= 0)
    ) {
      throw new Error(`Node "${n.id}" has invalid durationSec.`);
    }
    if (n.pins !== undefined) {
      if (!Array.isArray(n.pins)) {
        throw new Error(`Node "${n.id}" pins must be an array.`);
      }
      for (const pin of n.pins) {
        if (!pin || typeof pin !== 'object' || Array.isArray(pin)) {
          throw new Error(`Node "${n.id}" contains an invalid review pin.`);
        }
        const p = pin as Record<string, unknown>;
        if (
          typeof p.num !== 'number' ||
          !Number.isFinite(p.num) ||
          typeof p.x !== 'number' ||
          !Number.isFinite(p.x) ||
          typeof p.y !== 'number' ||
          !Number.isFinite(p.y) ||
          typeof p.timeSec !== 'number' ||
          !Number.isFinite(p.timeSec) ||
          typeof p.author !== 'string' ||
          typeof p.note !== 'string'
        ) {
          throw new Error(`Node "${n.id}" contains a malformed review pin.`);
        }
      }
    }
    nodes.push({
      ...(item as StudioNode),
      category: typeof n.category === 'string' ? n.category : n.type.toUpperCase(),
      meta: typeof n.meta === 'string' ? n.meta : '',
      inputs: validatedInputs,
      outputs: validatedOutputs,
    });
  }

  const edges: StudioEdge[] = [];
  for (const item of obj.edges) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each canvas edge must be an object.');
    }
    const e = item as Record<string, unknown>;
    if (
      typeof e.from !== 'string' ||
      typeof e.fromPort !== 'string' ||
      typeof e.to !== 'string' ||
      typeof e.toPort !== 'string'
    ) {
      throw new Error('Each canvas edge requires from, fromPort, to, and toPort.');
    }
    if (seenIds.has(e.from) && seenIds.has(e.to)) {
      edges.push({ from: e.from, fromPort: e.fromPort, to: e.to, toPort: e.toPort });
    }
  }

  return {
    version: 1,
    title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : 'video-workflow',
    aspectRatio:
      typeof obj.aspectRatio === 'string' && obj.aspectRatio.trim()
        ? obj.aspectRatio.trim()
        : '16:9',
    jobId: typeof obj.jobId === 'string' && obj.jobId.trim() ? obj.jobId.trim() : undefined,
    theme: obj.theme === 'flora' ? 'flora' : 'weave',
    updatedAt:
      typeof obj.updatedAt === 'string' && obj.updatedAt.trim()
        ? obj.updatedAt
        : new Date().toISOString(),
    ...(obj.timelineAssembly &&
    typeof obj.timelineAssembly === 'object' &&
    !Array.isArray(obj.timelineAssembly)
      ? { timelineAssembly: obj.timelineAssembly as TimelineSpec }
      : {}),
    nodes,
    edges,
  };
}

function safeShotId(raw: string, fallbackIndex: number): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  const candidate = cleaned.slice(0, 64) || `shot-${String(fallbackIndex + 1).padStart(2, '0')}`;
  try {
    assertSafeId(candidate, 'shot');
    return candidate;
  } catch {
    return `shot-${String(fallbackIndex + 1).padStart(2, '0')}`;
  }
}

/**
 * Compile a visual `StudioCanvasDocument` into a standard `pi-video-gen`
 * `RenderInput` (`render-input.json`) with zero changes to existing schemas.
 */
export function compileCanvasToRenderSpec(doc: StudioCanvasDocument): CompileCanvasResult {
  const warnings: string[] = [];
  const nodeById = new Map(doc.nodes.map((n) => [n.id, n]));

  // Find shared film style from the first prompt node (if present)
  const promptNode = doc.nodes.find((n) => n.type === 'prompt');
  const style = promptNode?.style?.trim() || promptNode?.tags?.join(', ') || undefined;

  // Order video shots top-to-bottom (y), breaking ties left-to-right (x)
  const videoNodes = doc.nodes
    .filter((n) => n.type === 'video')
    .sort((a, b) => a.y - b.y || a.x - b.x);

  if (videoNodes.length === 0) {
    throw new Error('Canvas must contain at least one video shot node to compile.');
  }

  const usedShotIds = new Set<string>();
  const shots: RenderShotInput[] = [];

  for (let i = 0; i < videoNodes.length; i++) {
    const vn = videoNodes[i]!;
    const baseSid = safeShotId(vn.shotId || vn.id, i);
    let sid = baseSid;
    let dupCounter = 2;
    while (usedShotIds.has(sid)) {
      const suffix = `-${dupCounter++}`;
      const truncated = baseSid.slice(0, Math.max(1, 64 - suffix.length));
      sid = `${truncated}${suffix}`;
      assertSafeId(sid, 'shot');
    }
    usedShotIds.add(sid);

    const incoming = doc.edges.filter((e) => e.to === vn.id);
    let firstFramePath: string | undefined = vn.firstFramePath;
    let lastFramePath: string | undefined = vn.lastFramePath;
    let upstreamPromptText: string | undefined;

    for (const edge of incoming) {
      const src = nodeById.get(edge.from);
      if (!src) continue;
      if (src.type === 'image' && src.imagePath) {
        if (edge.toPort === 'in-last') {
          lastFramePath = src.imagePath;
        } else {
          firstFramePath = src.imagePath;
        }
      } else if (src.type === 'prompt' && src.copy) {
        upstreamPromptText = src.copy;
      }
    }

    const shouldReuse = Boolean(vn.videoPath && vn.reuseExisting !== false);

    if (shouldReuse && vn.videoPath) {
      shots.push({
        id: sid,
        videoPath: vn.videoPath,
      });
      continue;
    }

    const visuals =
      vn.prompt?.visuals?.trim() ||
      (vn.camera ? `${vn.camera} camera, cinematic framing` : 'Cinematic wide shot, clean framing');
    const action =
      vn.prompt?.action?.trim() ||
      upstreamPromptText?.trim() ||
      'Subtle natural camera motion through the scene';
    const scene =
      vn.prompt?.scene?.trim() ||
      (!firstFramePath ? upstreamPromptText?.trim() || 'Studio scene' : undefined);

    const shot: RenderShotInput = {
      id: sid,
      prompt: {
        ...(scene ? { scene } : {}),
        visuals,
        action,
        ...(vn.prompt?.effects ? { effects: vn.prompt.effects } : {}),
        ...(vn.prompt?.audio ? { audio: vn.prompt.audio } : {}),
        ...(vn.prompt?.visibleCharacters?.length
          ? { visibleCharacters: vn.prompt.visibleCharacters }
          : {}),
      },
      ...(firstFramePath ? { firstFramePath } : {}),
      ...(lastFramePath ? { lastFramePath } : {}),
      ...(vn.referenceAssets?.length ? { referenceAssets: vn.referenceAssets } : {}),
      ...(vn.durationSec && Number.isFinite(vn.durationSec) ? { durationSec: vn.durationSec } : {}),
    };
    shots.push(shot);
  }

  // Optional HyperFrames or Remotion assembly node connected to master (or present on canvas)
  const codeNode = doc.nodes.find(
    (n): n is StudioNode & { type: 'hyperframes' | 'remotion' } =>
      n.type === 'hyperframes' || n.type === 'remotion',
  );
  let assembly: RenderInput['assembly'];
  if (codeNode) {
    if (!codeNode.projectDir) {
      warnings.push(
        `${codeNode.type === 'remotion' ? 'Remotion' : 'HyperFrames'} node "${codeNode.id}" has no projectDir set; falling back to default concat assembly.`,
      );
    } else if (codeNode.type === 'remotion' && !codeNode.compositionId) {
      warnings.push(
        `Remotion node "${codeNode.id}" has no compositionId set; falling back to default concat assembly.`,
      );
    } else {
      const totalDur =
        codeNode.durationSec ??
        shots.reduce((sum, _s, idx) => sum + (videoNodes[idx]?.durationSec ?? 4), 0);
      assembly = {
        type: codeNode.type,
        projectDir: codeNode.projectDir,
        ...(codeNode.entryPoint ? { entryPoint: codeNode.entryPoint } : {}),
        ...(codeNode.compositionId ? { compositionId: codeNode.compositionId } : {}),
        ...(Number.isFinite(totalDur) && totalDur > 0 ? { durationSec: totalDur } : {}),
        ...(codeNode.shotTimesSec ? { shotTimesSec: codeNode.shotTimesSec } : {}),
        ...(codeNode.assets && Object.keys(codeNode.assets).length > 0
          ? { assets: codeNode.assets }
          : {}),
        ...(codeNode.inputProps ? { inputProps: codeNode.inputProps } : {}),
      };
    }
  } else if (doc.timelineAssembly) {
    assembly = { type: 'timeline', timeline: doc.timelineAssembly };
  }

  const spec: RenderInput = {
    title: doc.title,
    aspectRatio: doc.aspectRatio,
    ...(style ? { style } : {}),
    ...(promptNode?.consistency?.trim() ? { consistency: promptNode.consistency.trim() } : {}),
    ...(promptNode?.negative?.trim() ? { negative: promptNode.negative.trim() } : {}),
    ...(promptNode?.characters?.length ? { characters: promptNode.characters } : {}),
    shots,
    ...(assembly ? { assembly } : {}),
  };

  return { spec, warnings };
}

/**
 * Convert an existing `.video-gen/<jobId>/` job (`manifest.json` + optional
 * `render-input.json`) into a clean, non-overlapping FLORA/Weave canvas graph.
 */
export function importJobToCanvas(opts: {
  jobId: string;
  manifest?: RenderJobManifest | undefined;
  renderSpec?: RenderInput | undefined;
  defaultModel?: string | undefined;
}): StudioCanvasDocument {
  const { jobId, manifest, renderSpec, defaultModel = 'seedance-2.6' } = opts;
  const nodes: StudioNode[] = [];
  const edges: StudioEdge[] = [];

  const title = renderSpec?.title || jobId;
  const aspectRatio = renderSpec?.aspectRatio || '16:9';
  const shotIds = renderSpec?.shots.length
    ? renderSpec.shots.map((s) => s.id)
    : Object.keys(manifest?.shots ?? {});

  // 1. Prompt brief node on the left
  const promptId = 'prompt-brief';
  const shotSummaryLines = (renderSpec?.shots ?? [])
    .slice(0, 4)
    .map(
      (s, idx) =>
        `${String(idx + 1).padStart(2, '0')} ${s.id}: ${s.prompt?.visuals ?? s.videoPath ?? 'shot'}`,
    );
  nodes.push({
    id: promptId,
    type: 'prompt',
    category: 'SCRIPT',
    meta: `${shotIds.length} SHOTS`,
    x: 68,
    y: 268,
    w: 268,
    h: 210,
    heading: title,
    style: renderSpec?.style,
    consistency: renderSpec?.consistency,
    negative: renderSpec?.negative,
    ...(renderSpec?.characters?.length ? { characters: renderSpec.characters } : {}),
    copy:
      shotSummaryLines.length > 0
        ? shotSummaryLines.join(' → ')
        : '从已有 .video-gen 任务导入的分镜脚本。双击空白处或点左侧栏可添加新节点。',
    tags: [aspectRatio, ...(renderSpec?.style ? [renderSpec.style.slice(0, 22)] : [defaultModel])],
    inputs: [],
    outputs: shotIds.map((sid, idx) => ({
      id: `out-${sid}`,
      y: Math.round(44 + (idx * 124) / Math.max(1, shotIds.length - 1 || 1)),
    })),
  });

  // 2. Reference frame nodes (if shots specify firstFramePath) & Video shot nodes
  const useTwoCols = shotIds.length > 4 && !renderSpec?.shots.some((s) => s.firstFramePath);
  const shotStartY = 68;
  const shotGapY = 224;
  const shotColGapX = 368;
  const createdImageNodes = new Map<string, string>();
  let imageIdx = 0;

  for (let i = 0; i < shotIds.length; i++) {
    const sid = shotIds[i]!;
    const specShot = renderSpec?.shots.find((s) => s.id === sid);
    const manShot = manifest?.shots[sid];
    const col = useTwoCols ? i % 2 : 0;
    const row = useTwoCols ? Math.floor(i / 2) : i;
    const y = shotStartY + row * shotGapY;

    let firstFrameNodeId: string | undefined;
    if (specShot?.firstFramePath) {
      firstFrameNodeId = createdImageNodes.get(specShot.firstFramePath);
      if (!firstFrameNodeId) {
        firstFrameNodeId = `img-${++imageIdx}`;
        createdImageNodes.set(specShot.firstFramePath, firstFrameNodeId);
        nodes.push({
          id: firstFrameNodeId,
          type: 'image',
          category: `FRAME · ${sid.toUpperCase()}`,
          meta: 'FIRST FRAME',
          x: 424,
          y,
          w: 276,
          h: 156,
          imagePath: specShot.firstFramePath,
          caption: specShot.firstFramePath.split(/[\\/]/).pop() || 'frame.png',
          inputs: [],
          outputs: [{ id: 'out-img', y: 78 }],
        });
      }
    }

    const vidNodeId = `vid-${sid}`;
    const status: StudioShotStatus = manShot?.state
      ? manShot.state
      : specShot?.videoPath
        ? 'local'
        : 'pending';
    const videoPath = manShot?.videoPath ?? specShot?.videoPath;
    const baseVidX = createdImageNodes.size > 0 ? 788 : 444;
    nodes.push({
      id: vidNodeId,
      type: 'video',
      category: `VIDEO · ${sid.toUpperCase()}`,
      meta: manShot?.source === 'local' ? 'LOCAL CLIP' : defaultModel.toUpperCase(),
      x: baseVidX + col * shotColGapX,
      y,
      w: 316,
      h: 178,
      shotId: sid,
      sourceJobId: jobId,
      status,
      taskId: manShot?.handle?.taskId,
      videoPath,
      ...(specShot?.firstFramePath ? { firstFramePath: specShot.firstFramePath } : {}),
      ...(specShot?.lastFramePath ? { lastFramePath: specShot.lastFramePath } : {}),
      ...(specShot?.referenceAssets?.length ? { referenceAssets: specShot.referenceAssets } : {}),
      reuseExisting: status === 'done' || status === 'local',
      durationSec: specShot?.durationSec ?? 4,
      prompt: specShot?.prompt,
      error: manShot?.error,
      inputs: [
        { id: 'in-first', y: 64 },
        { id: 'in-prompt', y: 116 },
      ],
      outputs: [{ id: 'out-vid', y: 89 }],
    });

    edges.push({
      from: promptId,
      fromPort: `out-${sid}`,
      to: vidNodeId,
      toPort: 'in-prompt',
    });
    if (firstFrameNodeId) {
      edges.push({
        from: firstFrameNodeId,
        fromPort: 'out-img',
        to: vidNodeId,
        toPort: 'in-first',
      });
    }
  }

  // Center prompt-brief vertically against the shot rows
  const totalRows = useTwoCols ? Math.ceil(shotIds.length / 2) : Math.max(1, shotIds.length);
  const midY = Math.max(200, shotStartY + Math.floor(((totalRows - 1) * shotGapY) / 2));
  nodes[0]!.y = Math.max(68, midY - 16);

  // 3. Optional HyperFrames / Remotion assembly node
  const assembly = renderSpec?.assembly;
  let assemblyNodeId: string | undefined;
  const maxShotRight = Math.max(...nodes.map((n) => n.x + n.w), 760);

  if (assembly && (assembly.type === 'hyperframes' || assembly.type === 'remotion')) {
    assemblyNodeId = `code-${assembly.type}`;
    nodes.push({
      id: assemblyNodeId,
      type: assembly.type,
      category: assembly.type === 'remotion' ? 'CODE · REMOTION' : 'CODE · HYPERFRAMES',
      meta:
        assembly.type === 'remotion' ? assembly.compositionId || 'COMPOSITION' : '60FPS LIVE HTML',
      x: maxShotRight + 108,
      y: midY - 12,
      w: 344,
      h: 194,
      status: 'local',
      projectDir: assembly.projectDir,
      entryPoint:
        assembly.entryPoint ?? (assembly.type === 'hyperframes' ? 'index.html' : undefined),
      compositionId: assembly.compositionId,
      durationSec: assembly.durationSec ?? Math.max(4, shotIds.length * 4),
      shotTimesSec: assembly.shotTimesSec,
      ...(assembly.assets && Object.keys(assembly.assets).length > 0
        ? { assets: assembly.assets }
        : {}),
      inputProps: assembly.inputProps,
      inputs: [{ id: 'in-shots', y: 97 }],
      outputs: [{ id: 'out-vid', y: 97 }],
    });
    for (const sid of shotIds) {
      edges.push({
        from: `vid-${sid}`,
        fromPort: 'out-vid',
        to: assemblyNodeId,
        toPort: 'in-shots',
      });
    }
  }

  // 4. Master Cut & Review node on the right
  const masterId = 'master-cut';
  const masterX = assemblyNodeId ? maxShotRight + 536 : maxShotRight + 124;
  const masterInputs: StudioPort[] = assemblyNodeId
    ? [{ id: 'in-assembly', y: 128 }]
    : shotIds.map((sid, idx) => ({
        id: `in-${sid}`,
        y: Math.round(48 + (idx * 164) / Math.max(1, shotIds.length - 1 || 1)),
      }));
  masterInputs.push({ id: 'in-aud', y: 224 });

  nodes.push({
    id: masterId,
    type: 'master',
    category: 'MASTER CUT · REVIEW',
    meta: manifest?.finalVideoPath ? `${aspectRatio} · READY` : `${aspectRatio} · PREVIEW`,
    x: masterX,
    y: Math.max(180, midY - 38),
    w: 448,
    h: 252,
    durationSec: shotIds.length * 4,
    finalVideoPath: manifest?.finalVideoPath,
    pins: [],
    inputs: masterInputs,
    outputs: [],
  });

  if (assemblyNodeId) {
    edges.push({
      from: assemblyNodeId,
      fromPort: 'out-vid',
      to: masterId,
      toPort: 'in-assembly',
    });
  } else {
    for (const sid of shotIds) {
      edges.push({
        from: `vid-${sid}`,
        fromPort: 'out-vid',
        to: masterId,
        toPort: `in-${sid}`,
      });
    }
  }

  return {
    version: 1,
    title,
    aspectRatio,
    jobId,
    theme: 'weave',
    updatedAt: manifest?.updatedAt ?? new Date().toISOString(),
    ...(assembly?.type === 'timeline' ? { timelineAssembly: assembly.timeline } : {}),
    nodes,
    edges,
  };
}

/**
 * Convert a standalone `video_compose` HyperFrames or Remotion job
 * (`hyperframes-input.json` / `remotion-input.json`) into a Studio canvas.
 */
export function importProjectJobToCanvas(opts: {
  jobId: string;
  kind: 'hyperframes' | 'remotion';
  projectDir: string;
  entryPoint?: string | undefined;
  compositionId?: string | undefined;
  durationSec?: number | undefined;
  assets?: Record<string, string> | undefined;
  finalVideoPath?: string | undefined;
  updatedAt?: string | undefined;
}): StudioCanvasDocument {
  const {
    jobId,
    kind,
    projectDir,
    entryPoint,
    compositionId,
    durationSec = 12,
    assets = {},
    finalVideoPath,
    updatedAt,
  } = opts;
  const nodes: StudioNode[] = [];
  const edges: StudioEdge[] = [];

  const assetEntries = Object.entries(assets);
  const codeId = `code-${kind}`;
  const codeX = assetEntries.length > 0 ? 480 : 120;
  const midY = Math.max(160, 68 + Math.floor((Math.max(1, assetEntries.length - 1) * 190) / 2));

  assetEntries.forEach(([aid, filePath], idx) => {
    const isVideo = /\.(mp4|webm|mov)$/i.test(filePath);
    const isAudio = /\.(mp3|wav|m4a|ogg)$/i.test(filePath);
    const nid = `asset-${aid}`;
    const y = 68 + idx * 190;
    if (isAudio) {
      nodes.push({
        id: nid,
        type: 'audio',
        category: `AUDIO · ${aid.toUpperCase()}`,
        meta: 'ASSET',
        x: 68,
        y,
        w: 300,
        h: 64,
        audioPath: filePath,
        durationSec,
        inputs: [],
        outputs: [{ id: 'out-aud', y: 32 }],
      });
      edges.push({ from: nid, fromPort: 'out-aud', to: codeId, toPort: 'in-shots' });
    } else if (isVideo) {
      nodes.push({
        id: nid,
        type: 'video',
        category: `VIDEO · ${aid.toUpperCase()}`,
        meta: 'LOCAL CLIP',
        shotId: aid,
        status: 'local',
        videoPath: filePath,
        reuseExisting: true,
        x: 68,
        y,
        w: 300,
        h: 168,
        durationSec: 4,
        inputs: [],
        outputs: [{ id: 'out-vid', y: 84 }],
      });
      edges.push({ from: nid, fromPort: 'out-vid', to: codeId, toPort: 'in-shots' });
    } else {
      nodes.push({
        id: nid,
        type: 'image',
        category: `IMAGE · ${aid.toUpperCase()}`,
        meta: 'ASSET',
        imagePath: filePath,
        x: 68,
        y,
        w: 276,
        h: 156,
        inputs: [],
        outputs: [{ id: 'out-img', y: 78 }],
      });
      edges.push({ from: nid, fromPort: 'out-img', to: codeId, toPort: 'in-shots' });
    }
  });

  nodes.push({
    id: codeId,
    type: kind,
    category: kind === 'remotion' ? 'CODE · REMOTION' : 'CODE · HYPERFRAMES',
    meta: kind === 'remotion' ? compositionId || 'COMPOSITION' : entryPoint || '60FPS LIVE HTML',
    status: 'local',
    projectDir,
    entryPoint: entryPoint ?? (kind === 'hyperframes' ? 'index.html' : undefined),
    compositionId,
    durationSec,
    ...(assetEntries.length > 0 ? { assets } : {}),
    x: codeX,
    y: midY,
    w: 360,
    h: 204,
    inputs: [{ id: 'in-shots', y: 102 }],
    outputs: [{ id: 'out-vid', y: 102 }],
  });

  nodes.push({
    id: 'master-cut',
    type: 'master',
    category: 'MASTER CUT · REVIEW',
    meta: finalVideoPath ? '16:9 · READY' : '16:9 · PREVIEW',
    x: codeX + 468,
    y: Math.max(136, midY - 24),
    w: 448,
    h: 252,
    durationSec,
    finalVideoPath,
    pins: [],
    inputs: [{ id: 'in-assembly', y: 126 }],
    outputs: [],
  });
  edges.push({ from: codeId, fromPort: 'out-vid', to: 'master-cut', toPort: 'in-assembly' });

  return {
    version: 1,
    title: jobId,
    aspectRatio: '16:9',
    jobId,
    theme: 'weave',
    updatedAt: updatedAt ?? new Date().toISOString(),
    nodes,
    edges,
  };
}

/** Starter template when `.video-gen/` has no jobs yet. */
export function createStarterCanvas(defaultModel = 'seedance-2.6'): StudioCanvasDocument {
  return {
    version: 1,
    title: 'new-video-workflow',
    aspectRatio: '16:9',
    theme: 'weave',
    updatedAt: new Date().toISOString(),
    nodes: [
      {
        id: 'prompt-brief',
        type: 'prompt',
        category: 'SCRIPT',
        meta: '2 SHOTS · 16:9',
        x: 68,
        y: 256,
        w: 268,
        h: 204,
        heading: '新视频工作流脚本',
        style: 'cinematic, 35mm anamorphic, natural lighting',
        copy: '01 开场推轨镜头 → 02 HyperFrames 60fps HTML 矢量字效 / Remotion 合成 → 成片导出。',
        tags: ['16:9', defaultModel],
        inputs: [],
        outputs: [
          { id: 'out-s1', y: 74 },
          { id: 'out-s2', y: 132 },
        ],
      },
      {
        id: 'vid-shot-01',
        type: 'video',
        category: 'VIDEO · SHOT 01',
        meta: defaultModel.toUpperCase(),
        shotId: 'shot-01',
        status: 'draft',
        x: 452,
        y: 120,
        w: 316,
        h: 178,
        durationSec: 4,
        camera: 'Push-in',
        prompt: {
          scene: 'Minimalist architectural studio desk at blue hour',
          visuals: 'Slow dolly push-in, 35mm anamorphic lens, shallow depth of field',
          action: 'Warm practical lamp highlights brushed aluminum details',
        },
        inputs: [
          { id: 'in-first', y: 64 },
          { id: 'in-prompt', y: 116 },
        ],
        outputs: [{ id: 'out-vid', y: 89 }],
      },
      {
        id: 'code-hyperframes',
        type: 'hyperframes',
        category: 'CODE · HYPERFRAMES',
        meta: '60FPS LIVE HTML',
        status: 'local',
        x: 452,
        y: 368,
        w: 316,
        h: 178,
        durationSec: 4,
        entryPoint: 'index.html',
        inputs: [{ id: 'in-prompt', y: 89 }],
        outputs: [{ id: 'out-vid', y: 89 }],
      },
      {
        id: 'aud-vo',
        type: 'audio',
        category: 'AUDIO',
        meta: 'LOCAL / EDGE-TTS',
        x: 452,
        y: 604,
        w: 316,
        h: 64,
        durationSec: 8,
        ttsLine: '欢迎使用 Pi Video Studio 可视化视频工作流。',
        inputs: [],
        outputs: [{ id: 'out-aud', y: 32 }],
      },
      {
        id: 'master-cut',
        type: 'master',
        category: 'MASTER CUT · REVIEW',
        meta: '16:9 · PREVIEW',
        x: 892,
        y: 230,
        w: 448,
        h: 252,
        durationSec: 8,
        pins: [],
        inputs: [
          { id: 'in-1', y: 64 },
          { id: 'in-2', y: 128 },
          { id: 'in-aud', y: 196 },
        ],
        outputs: [],
      },
    ],
    edges: [
      { from: 'prompt-brief', fromPort: 'out-s1', to: 'vid-shot-01', toPort: 'in-prompt' },
      { from: 'prompt-brief', fromPort: 'out-s2', to: 'code-hyperframes', toPort: 'in-prompt' },
      { from: 'vid-shot-01', fromPort: 'out-vid', to: 'master-cut', toPort: 'in-1' },
      { from: 'code-hyperframes', fromPort: 'out-vid', to: 'master-cut', toPort: 'in-2' },
      { from: 'aud-vo', fromPort: 'out-aud', to: 'master-cut', toPort: 'in-aud' },
    ],
  };
}
