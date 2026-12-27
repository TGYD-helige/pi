/** Bound a string to at most `maxBytes` UTF-8 bytes without splitting Unicode code points. */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let bytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (bytes + charBytes > maxBytes) break;
    out += char;
    bytes += charBytes;
  }
  return out;
}

export type AgentToolError = {
  code: string;
  message: string;
  cause?: { message: string; source?: string; code?: string };
  recovery?: string;
};

function errorLine(text: string, limit = 2048): string {
  return truncateUtf8Bytes(text.replace(/[\r\n]+/g, ' ').trim(), limit).trim();
}

/** Format a tool error using the unified agent-facing error contract. */
export function agentToolErrorResult(error: AgentToolError) {
  const safe: AgentToolError = {
    code: /^[a-z0-9_]{1,128}$/i.test(error.code) ? error.code : 'tool_failed',
    message: errorLine(error.message) || 'Tool operation failed.',
    ...(error.cause?.message && errorLine(error.cause.message, 4096)
      ? {
          cause: {
            message: errorLine(error.cause.message, 4096),
            ...(error.cause.source ? { source: errorLine(error.cause.source, 128) } : {}),
            ...(error.cause.code ? { code: errorLine(error.cause.code, 128) } : {}),
          },
        }
      : {}),
    ...(error.recovery ? { recovery: errorLine(error.recovery) } : {}),
  };
  const lines = [`[${safe.code}] ${safe.message}`];
  if (safe.cause) {
    const source = safe.cause.source ? ` (${safe.cause.source})` : '';
    lines.push(`Cause${source}: ${safe.cause.message}`);
  }
  if (safe.recovery) lines.push(`Recovery: ${safe.recovery}`);
  return {
    content: [{ type: 'text' as const, text: lines.join('\n') }],
    structuredContent: { error: safe },
    isError: true as const,
  };
}
