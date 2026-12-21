import { agentToolErrorResult, describeToolError, SafeToolError } from '@amaster.ai/pi-shared';
import { StringEnum } from '@earendil-works/pi-ai';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { Type } from 'typebox';

export const SESSION_DESCRIPTION =
  'Retain the current live browser before waiting for human QR login, MFA, or another operation that must preserve the original page. Ordinary tasks do not need retention. Check status after resuming, re-list pages, and release retention when the handoff is complete or cancelled. Calling release on a stalled or failed external session resets the local session bridge so a subsequent tool call can connect cleanly. Retention consumes resources and cannot extend website login deadlines.';

export const sessionParameters: ReturnType<typeof Type.Object> = Type.Object({
  action: StringEnum(['retain', 'status', 'release'] as const),
});

export type SessionAction = 'retain' | 'status' | 'release';
export type SessionRefusalCode =
  | 'session_busy'
  | 'session_expired'
  | 'session_cleanup_partial'
  | 'stale_page_state'
  | 'reconnect_exhausted'
  | 'browser_launch_backoff';

export async function sessionToolResult(
  action: unknown,
  control?: (action: SessionAction, signal?: AbortSignal) => Promise<object>,
  signal?: AbortSignal,
) {
  try {
    if (!['retain', 'status', 'release'].includes(String(action))) {
      throw new BrowserSessionError('Expected retain, status, or release.');
    }
    if (!control) throw new Error('Browser session retention is not configured.');
    const status = await control(action as SessionAction, signal);
    return { content: [{ type: 'text' as const, text: JSON.stringify(status) }], details: status };
  } catch (error) {
    if (signal?.aborted) throw error;
    const refusal = sessionRefusalResult(error);
    if (refusal) return { ...refusal, details: {} };
    const failure = describeToolError(
      'Browser session operation',
      error,
      'The action may have completed. Inspect the original page before retrying.',
    );
    if (error instanceof SafeToolError) failure.error = error.message;
    if (!control) failure.error = 'Browser session retention is not configured.';
    console.error(
      `[pi-browser-use] browser session control failed (category=${failure.errorCategory})`,
    );
    return {
      isError: true,
      content: [{ type: 'text' as const, text: failure.error }],
      structuredContent: failure,
      details: {},
    };
  }
}

export class BrowserToolNotDispatched extends SafeToolError {
  readonly code?: SessionRefusalCode;
  constructor(error: unknown) {
    super('Browser preflight', error, 'Check the browser connection before retrying.');
    this.message = `The browser tool call was not sent. ${this.message}`;
    if (
      (error instanceof BrowserSessionError || error instanceof BrowserToolNotDispatched) &&
      error.code
    )
      this.code = error.code;
  }
}

export class BrowserSessionError extends SafeToolError {
  constructor(
    message: string,
    cause?: unknown,
    readonly code?: SessionRefusalCode,
  ) {
    super('Browser session', cause);
    this.message = message;
    this.name = 'BrowserSessionError';
  }
}

export function sessionRefusalResult(error: unknown) {
  if (
    (error instanceof BrowserSessionError || error instanceof BrowserToolNotDispatched) &&
    error.code
  )
    return agentToolErrorResult({
      code: error.code,
      message: error.message,
      ...(error.upstreamMessage ? { cause: { message: error.upstreamMessage } } : {}),
    });
}

export function scriptValue(value: unknown): unknown {
  const result = CallToolResultSchema.parse(value);
  const text =
    result.content
      ?.filter((item) => item.type === 'text')
      .map((item) => item.text ?? '')
      .join('\n') ?? '';
  const match = /```json\s*([\s\S]*?)\s*```/.exec(text);
  if (result.isError || !match)
    throw new BrowserSessionError('The original browser page could not be verified.');
  return JSON.parse(match[1]!);
}
