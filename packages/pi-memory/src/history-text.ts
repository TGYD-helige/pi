import { redactMemoryText, scanForThreats } from '@amaster.ai/pi-shared/threat-patterns';

export const MAX_EVIDENCE_RESULTS_PER_TURN = 3;

/** Preserve both context and conclusions without pretending an excerpt is complete. */
export function historyExcerpt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '\n[history middle omitted]\n';
  if (maxChars <= marker.length + 2) return text.slice(0, Math.max(0, maxChars));
  const head = Math.floor((maxChars - marker.length) / 2);
  return `${text.slice(0, head)}${marker}${text.slice(-(maxChars - marker.length - head))}`;
}

export function evidenceExcerpt(text: string): string {
  const redacted = redactMemoryText(text)
    .replace(/^Traceback \(most recent call last\):[\s\S]*/m, '[Traceback omitted]')
    .replace(
      /^[ \t]+at (?:[^\r\n]*\()?(?:(?:file:|node:|https?:\/\/|\/|[A-Za-z]:\\)[^\r\n]*:\d+:\d+|native|<anonymous>|index \d+)\)?[ \t]*$/gm,
      '',
    );
  const excerpt = historyExcerpt(redacted, 1000);
  return scanForThreats(excerpt, 'strict').length ? '[Excerpt blocked]' : excerpt;
}
