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

function isStackFrame(line: string): boolean {
  const prefix = /^[ \t]+at /.exec(line);
  if (!prefix) return false;
  const frame = line.slice(prefix[0].length).trimEnd();
  const openParen = frame.lastIndexOf('(');
  const location = openParen !== -1 && frame.endsWith(')') ? frame.slice(openParen + 1, -1) : frame;
  return (
    /^(?:native|<anonymous>|index \d+)$/.test(location) ||
    /^(?:file:|node:|https?:\/\/|\/|[A-Za-z]:\\).*:\d+:\d+$/.test(location)
  );
}

export function evidenceExcerpt(text: string): string {
  const redacted = redactMemoryText(text).replace(
    /^Traceback \(most recent call last\):[\s\S]*/m,
    '[Traceback omitted]',
  );
  // Redact before clipping so truncation cannot remove credential delimiters.
  const lines = historyExcerpt(redacted, 4000).split(/\r?\n/);
  const excerpt = historyExcerpt(lines.filter((line) => !isStackFrame(line)).join('\n'), 1000);
  return scanForThreats(excerpt, 'strict').length ? '[Excerpt blocked]' : excerpt;
}
