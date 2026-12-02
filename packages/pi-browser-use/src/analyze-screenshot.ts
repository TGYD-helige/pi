import {
  classifyError,
  createModelErrorCapture,
  describeMcpError,
  SafeToolError,
  ValidationError,
} from '@amaster.ai/pi-shared';
/**
 * Optional vision-model integration.
 *
 * Takes a screenshot via the upstream take_screenshot tool, sends it to a
 * vision model, and returns the analysis as text. This lets the LLM identify
 * elements by visual attributes (color, layout, coordinates) when the
 * accessibility tree is insufficient.
 *
 * Both extension mode and CLI mode resolve credentials from Pi's model registry.
 */

import type { TextContent as AiTextContent } from '@earendil-works/pi-ai';
import type { VisionModelConfig } from './config.js';
import type { DevToolsClient } from './index.js';
import { sessionRefusalResult } from './session-control.js';

const MAX_UPSTREAM_DETAIL_BYTES = 4096;

function truncateUtf8Bytes(text: string, maxBytes: number): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (Buffer.byteLength(trimmed, 'utf8') <= maxBytes) return trimmed;
  let out = '';
  let bytes = 0;
  for (const char of trimmed) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (bytes + charBytes > maxBytes) break;
    out += char;
    bytes += charBytes;
  }
  return out || undefined;
}

/** System prompt for the vision analysis model. */
export const VISUAL_SYSTEM_PROMPT = `You are a Visual Analysis Agent. You receive a screenshot of a browser page and an instruction.

Your job is to ANALYZE the screenshot and provide precise information that a browser automation agent can act on.

COORDINATE SYSTEM:
- Coordinates are pixel-based relative to the viewport
- (0,0) is top-left of the visible area
- Estimate element positions from the screenshot

RESPONSE FORMAT:
- For coordinate identification: provide exact (x, y) pixel coordinates
- For element identification: describe the element's visual location and appearance
- For layout analysis: describe the spatial relationships between elements
- Be concise and actionable

IMPORTANT:
- You are NOT performing actions — you are only providing visual analysis
- Include coordinates when possible so the caller can use click_at(x, y)
- If the element is not visible in the screenshot, say so explicitly`;

/**
 * Abstraction for calling a vision model.
 * Extension mode and CLI mode each provide their own implementation.
 */
export type VisionCaller = (
  instruction: string,
  imageBase64: string,
  mimeType: string,
  signal?: AbortSignal,
) => Promise<string>;

/** Create a VisionCaller that resolves credentials from Pi's model registry. Used in CLI standalone mode. */
export function createFetchVisionCaller(visionConfig: VisionModelConfig): VisionCaller {
  // Imported lazily: pi-ai and pi-coding-agent are heavy and only needed on an actual vision call.
  const initializeRegistry = () =>
    import('@earendil-works/pi-coding-agent').then(({ ModelRegistry, ModelRuntime }) =>
      ModelRuntime.create().then((modelRuntime) => new ModelRegistry(modelRuntime)),
    );

  let registryPromise: ReturnType<typeof initializeRegistry> | undefined;

  return async (
    instruction: string,
    imageBase64: string,
    mimeType: string,
    signal?: AbortSignal,
  ): Promise<string> => {
    signal?.throwIfAborted();
    registryPromise ??= initializeRegistry().catch((error) => {
      registryPromise = undefined;
      throw new SafeToolError(
        'Initialize vision registry',
        error,
        'Check the vision model registry before retrying.',
      );
    });
    const [registry, { completeModelRequest }] = await Promise.all([
      registryPromise,
      import('@amaster.ai/pi-shared/models'),
    ]);
    signal?.throwIfAborted();
    const model = registry.find(visionConfig.provider, visionConfig.model);
    if (!model) {
      throw new ValidationError(
        'Vision model not found in model registry. Check the configured provider/model.',
        'configuration_error',
      );
    }

    const auth = await registry.getApiKeyAndHeaders(model);
    signal?.throwIfAborted();
    if (!auth.ok) {
      throw new ValidationError(
        'Auth failed for vision model: credentials are unavailable. Check the vision model credentials.',
        'configuration_error',
      );
    }

    const modelErrors = createModelErrorCapture();
    const result = await completeModelRequest(
      registry,
      model,
      {
        systemPrompt: VISUAL_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user' as const,
            content: [
              {
                type: 'text' as const,
                text: `Analyze this screenshot and respond to the following instruction:\n\n${instruction}`,
              },
              { type: 'image' as const, data: imageBase64, mimeType },
            ],
            timestamp: Date.now(),
          },
        ],
      },
      { maxTokens: 2048, ...(signal ? { signal } : {}), ...modelErrors.fetchOptions(model.api) },
      auth,
    );

    signal?.throwIfAborted();
    if (result.stopReason === 'error' || result.stopReason === 'aborted') {
      throw modelErrors.error(
        'Vision model request',
        result,
        'Use accessibility tree elements instead.',
      );
    }

    const analysis = result.content
      .filter((c): c is AiTextContent => c.type === 'text')
      .map((c) => c.text)
      .join('');
    if (!analysis.trim())
      throw new ValidationError(
        'Vision model returned no analysis. Use accessibility tree elements instead.',
        'invalid_response',
      );
    return analysis;
  };
}

// ---------------------------------------------------------------------------
// Main handler (framework-agnostic)
// ---------------------------------------------------------------------------

/**
 * Capture a screenshot via the upstream tool and analyze it with the provided vision caller.
 * The caller abstraction allows extension mode (pi-ai) and CLI mode (raw fetch) to share logic.
 */
export async function handleAnalyzeScreenshot(
  client: DevToolsClient,
  callVision: VisionCaller,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
  structuredContent?:
    | { error?: string; errorCategory: string; httpStatus?: number; phase: string }
    | NonNullable<ReturnType<typeof sessionRefusalResult>>['structuredContent'];
}> {
  const instruction = String(args.instruction ?? '');
  const screenshotArgs = typeof args.pageId === 'number' ? { pageId: args.pageId } : {};
  let phase = 'capture';

  try {
    const screenshotResult = await client.callTool('take_screenshot', screenshotArgs, signal);
    signal?.throwIfAborted();
    if (screenshotResult.isError) {
      const failure = describeMcpError(
        'Screenshot capture',
        screenshotResult,
        'Use accessibility tree elements instead.',
      );
      console.error(
        `[pi-browser-use] screenshot capture failed (category=${failure.errorCategory})`,
      );
      return {
        content: [{ type: 'text', text: failure.error }],
        isError: true,
        structuredContent: { ...failure, phase },
      };
    }

    let imageBase64 = '';
    let mimeType = 'image/png';
    if (screenshotResult.content && Array.isArray(screenshotResult.content)) {
      for (const item of screenshotResult.content) {
        if (item.type === 'image' && item.data) {
          imageBase64 = item.data;
          mimeType = item.mimeType ?? 'image/png';
          break;
        }
      }
    }

    if (!imageBase64) {
      throw new ValidationError(
        'Failed to capture screenshot for visual analysis. Use accessibility tree elements instead.',
        'invalid_response',
      );
    }

    phase = 'vision';
    const analysis = await callVision(instruction, imageBase64, mimeType, signal);
    signal?.throwIfAborted();

    if (!analysis.trim())
      throw new ValidationError(
        'Visual model returned no analysis. Use accessibility tree elements instead.',
        'invalid_response',
      );

    const { truncateHead } = await import('@earendil-works/pi-coding-agent');
    signal?.throwIfAborted();
    const bounded = truncateHead(analysis, {
      maxBytes: 50 * 1024 - 128,
      maxLines: 1998,
    });
    if (!bounded.content.trim())
      throw new ValidationError(
        'Visual analysis exceeds the output limit. Request a shorter analysis.',
        'invalid_response',
      );
    return {
      content: [
        {
          type: 'text',
          text:
            `Visual Analysis Result:\n${bounded.content}` +
            (bounded.truncated ? '\n[Visual analysis truncated; request a smaller result.]' : ''),
        },
      ],
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (phase === 'capture') {
      const refusal = sessionRefusalResult(error);
      if (refusal) return refusal;
    }
    const errorMsg = error instanceof Error ? error.message : String(error);
    if (phase === 'vision' && errorMsg.includes('not found in model registry'))
      phase = 'model_lookup';
    if (phase === 'vision' && errorMsg.startsWith('Auth failed for vision model:'))
      phase = 'authentication';

    const isModelError =
      phase !== 'capture' &&
      (errorMsg.includes('404') ||
        errorMsg.includes('403') ||
        errorMsg.includes('not found') ||
        errorMsg.includes('permission'));

    const failure = classifyError(error);
    const status = failure.httpStatus?.toString() ?? errorMsg.match(/\b([45]\d{2})\b/)?.[1];
    const category =
      failure.errorCategory === 'timeout'
        ? 'timeout'
        : failure.errorCategory === 'cancelled'
          ? 'cancelled'
          : status
            ? 'http'
            : failure.errorCategory === 'network_error'
              ? 'network'
              : failure.errorCategory === 'invalid_response'
                ? 'invalid_response'
                : phase === 'model_lookup' || phase === 'authentication'
                  ? 'configuration'
                  : /timeout|timed out/i.test(errorMsg)
                    ? 'timeout'
                    : /fetch failed|ECONN|ENOTFOUND/i.test(errorMsg)
                      ? 'network'
                      : 'unknown';
    const errorType =
      error instanceof Error &&
      ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'TimeoutError'].includes(error.name)
        ? error.name
        : 'UnknownError';
    const httpReasons: Record<string, string> = {
      '400': 'Request parameters or input were rejected.',
      '401': 'Service credentials were rejected.',
      '403': 'Service access was denied.',
      '404': 'Requested model or endpoint is not available.',
      '408': 'Service request timed out.',
      '429': 'Service rate limit or quota was exceeded.',
    };
    const upstreamDetail =
      error instanceof SafeToolError
        ? error.upstreamMessage
          ? truncateUtf8Bytes(error.upstreamMessage, MAX_UPSTREAM_DETAIL_BYTES)
          : undefined
        : truncateUtf8Bytes(errorMsg, MAX_UPSTREAM_DETAIL_BYTES);
    let reason = error instanceof SafeToolError ? error.message : `Unexpected ${errorType}.`;
    if (category === 'cancelled') reason = 'Request was cancelled.';
    if (category === 'timeout') reason = 'Request timed out.';
    if (category === 'network') reason = 'Could not connect to the service.';
    if (phase === 'model_lookup') reason = 'Configured vision model is not registered.';
    if (phase === 'authentication') reason = 'Vision credentials could not be resolved.';
    if (status) {
      const fallback = status.startsWith('5')
        ? 'Service failed to handle the request.'
        : 'Service rejected the request.';
      reason = `HTTP ${status}: ${httpReasons[status] ?? fallback}`;
    }
    const fields = [
      'temperature',
      'max_tokens',
      'max_completion_tokens',
      'reasoning_effort',
      'thinking',
      'image_url',
      'messages',
      'stream',
      'model',
    ].filter((field) => !(error instanceof SafeToolError) && errorMsg.includes(field));
    console.error(
      `[pi-browser-use] visual analysis failed (phase=${phase}, status=${status ?? 'unknown'}, category=${category}, fields=${fields.join(',') || 'none'}): ${reason}`,
    );

    const fallbackMsg = isModelError
      ? 'Visual analysis model is not available. Use accessibility tree elements (uids from take_snapshot) for all interactions instead.'
      : 'Visual analysis failed. Use accessibility tree elements instead.';

    const message = `${fallbackMsg}\nFailure at ${phase}: ${reason}${fields.length ? ` Fields: ${fields.join(', ')}.` : ''}`;
    const displayCause =
      upstreamDetail && !reason.includes(upstreamDetail) ? upstreamDetail : undefined;
    return {
      content: [
        { type: 'text', text: displayCause ? `${message}\nCause: ${displayCause}` : message },
      ],
      structuredContent: {
        error: message,
        ...(upstreamDetail ? { cause: upstreamDetail } : {}),
        ...failure,
        phase,
      },
      isError: true,
    };
  }
}
