export const timelineOptions =
  'In timeline-input.json, top-level bgmVolume (0-1, default 0.18) requires a bgm path. Set loop: true only on video segments with sourceAudio.muted: true and trimStartSec zero or omitted. Use loop: true to repeat the clip to fill durationSec.';
export const paidApproval =
  'Before a paid submission, confirm explicit user approval for the exact assets, provider/account, model, clip count and duration. State the count and duration. Ask again if any of these change. Do not resubmit interrupted jobs.';

export const video_generate = {
  name: 'video_generate',
  description: `Generate one video-model clip directly from a structured prompt and optional frames or trusted assets. Pass the supplied firstFrameSha256 unchanged with an Image Studio firstFrame. Use video_render for a prepared batch with recovery. ${paidApproval}`,
} as const;
export const video_capabilities = {
  name: 'video_capabilities',
  description:
    "Read-only: list the active video model's capabilities (duration range, resolutions, aspect ratios, native audio, first/last-frame support, trusted asset modalities) and the registered models. Call before composing AI video prompts or shot books; local video_compose does not need it.",
} as const;
export const video_compose = {
  name: 'video_compose',
  description: `Compose existing media locally: lossless concat (compose-input.json), FFmpeg timeline (timeline-input.json), or a trusted HyperFrames (default) / Remotion project (hyperframes-input.json / remotion-input.json). No video-model calls; timeline narration may use network TTS. ${timelineOptions}`,
} as const;
export const video_render = {
  name: 'video_render',
  description: `Execute a prepared render-input.json with generated and existing video shots. Only generated shots call a paid model; resume persisted tasks and assemble by concat, FFmpeg timeline, or HyperFrames (default for new animation) / Remotion. ${paidApproval}`,
} as const;
