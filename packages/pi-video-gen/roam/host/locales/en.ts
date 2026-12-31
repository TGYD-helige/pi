const label = (shot: string) => (shot ? `Shot ${shot}` : 'Rendered video');
export const en = {
  note: 'Use the generation provider on the session machine. Charges may apply.',
  hidden: 'Generation is disabled here.',
  settings: 'Models, settings and diagnostics',
  generate: 'Generate videos',
  capabilities: 'Model capabilities',
  render: 'Render shots',
  compose: 'Compose videos',
  title: 'Video Studio',
  preview: 'Video preview',
  reading: 'Loading jobs…',
  needFolder: 'Open a project or session with a working folder.',
  readFailed: 'Cannot read the job. Check file permissions, shot count and media sizes.',
  loading: 'Loading Video Studio…',
  ownerOnly: 'Open Video Studio as the Roam owner.',
  unavailable: 'Could not load Video Studio. Reopen it to retry.',
  canvasDraft: (text: string) => `【Canvas · ${text}】`,
  videoDraft: (job: string, shot: number, take: number, frame: number, time: string) =>
    `【Video · ${job ? `Job ${job} · ` : ''}Shot ${shot} · V${take} · Frame ${frame} · ${job ? 'Preview ' : ''}${time}s】`,
  outputOnly: (_shot: string) => `Only the rendered video is available for this job.`,
  missingHash: (shot: string) => `Shot ${shot} has no local video checksum. Check the job files.`,
  invalidHash: (_shot: string) => `Missing or invalid checksum for the rendered video.`,
  sizeLimit: (shot: string) => `${label(shot)} is missing or too large.`,
  insecure: (_shot: string) => `Video verification requires HTTPS or localhost.`,
  hashMismatch: (shot: string) =>
    `${label(shot)} does not match the render record. Restore the original video and retry.`,
};
