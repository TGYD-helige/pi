import type { StudioCanvasDocument, StudioNode, StudioNodeType } from '../src/studio/schema.js';

export type { StudioCanvasDocument, StudioNode, StudioNodeType };

export type StudioBoot = {
  token: string;
  cwd?: string;
  cwdName: string;
  defaultModel: string;
  projectTrusted: boolean;
  embed: boolean;
  mediaRoute?: string;
  previewRoute?: string;
  mediaOrigin?: string;
};

export type StudioJobItem = {
  jobId: string;
  state: string;
  shotsTotal: number;
  shotsDone: number;
  shotsAmbiguous: number;
  finalVideoPath?: string;
  updatedAt?: string;
};

export type StudioProjectItem = {
  kind: 'hyperframes' | 'remotion';
  projectDir: string;
  label: string;
  entryPoint?: string;
  compositionId?: string;
};

export type DragCable = {
  fromId: string;
  fromPort: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
};

export type TimelineSegment = {
  node: StudioNode;
  start: number;
  end: number;
  dur: number;
  firstFramePath?: string;
};

export type StudioState = {
  viewMode: 'canvas' | 'timeline';
  tlSource: 'sequence' | 'hyperframes' | 'remotion';
  tlPlayheadSec: number;
  tlPlaying: boolean;
  tlTimer: ReturnType<typeof setInterval> | null;
  tlActiveStageKey: string;
  cwd: string;
  doc: StudioCanvasDocument | null;
  jobs: StudioJobItem[];
  projects: StudioProjectItem[];
  dirty: boolean;
  docRev: number;
  docInstanceId: number;
  autosaveTimer: ReturnType<typeof setTimeout> | null;
  autosaveBlocked: boolean;
  savesSuspended: boolean;
  saveInFlight: Promise<boolean> | null;
  runSubmitting: boolean;
  undoStack: string[];
  panX: number;
  panY: number;
  zoom: number;
  selectedId: string | null;
  dragCable: DragCable | null;
  livePreviewIds: Set<string>;
  soundNodeId: string | null;
  activeRunJobId: string | null;
  runPollTimer: ReturnType<typeof setTimeout> | null;
  wiresRaf: number;
  scrubRaf: number;
  spawnSeq: number;
  simTimes: Map<string, number>;
  simPlaying: Set<string>;
};

export type WorkspaceSwitchResult = {
  ok?: boolean;
  cwd?: string;
  cwdName?: string;
  projectTrusted?: boolean;
  gen?: number;
  error?: string;
};

declare global {
  interface Window {
    __PI_STUDIO_BOOT__?: StudioBoot;
    __PI_STUDIO_MEDIA_ORIGIN__?: string;
    __PI_STUDIO_SET_WORKSPACE__?: (cwd: string) => Promise<WorkspaceSwitchResult>;
  }
}
