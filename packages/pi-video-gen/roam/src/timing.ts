export const fps = 30;
export type Span = { start: number; frames: number };

export function shotAt(shots: Span[], frame: number) {
  const index = shots.findIndex((s) => frame < s.start + s.frames);
  return index < 0 ? shots.length - 1 : index;
}

export function totalFrames(shots: Span[]) {
  const last = shots.at(-1);
  return last ? last.start + last.frames : 0;
}
