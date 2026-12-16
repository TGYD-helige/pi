import {
  agentToolErrorResult,
  describeMcpError,
  extractMcpErrorText,
  truncateUtf8Bytes,
} from '@amaster.ai/pi-shared';
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
} from '@earendil-works/pi-coding-agent';

const MAX_RESULT_BYTES = DEFAULT_MAX_BYTES - 2 * 1024;
const MAX_DETAILS_BYTES = 18 * 1024;
const SERIALIZATION_OVERHEAD_BYTES = 1_024;

const READ_ONLY_INSPECTION_TOOLS = new Set([
  'get_browser_state',
  'get_window_state',
  'list_windows',
  'list_sessions',
  'get_session',
  'get_guide',
  'get_config',
  'get_clipboard',
  'get_screen_info',
  'screenshot',
  'verify_state',
]);

function isReadOnlyNextCall(value: unknown): boolean {
  const rec = asRecord(value);
  const tool = typeof rec?.tool === 'string' ? rec.tool.replace(/^computer_use_/, '') : '';
  return READ_ONLY_INSPECTION_TOOLS.has(tool);
}

export interface McpContentItem {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface McpToolResult {
  content?: McpContentItem[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export type PiToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isPositiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function byteLength(value: unknown): number {
  if (value === undefined) return 0;
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? 0 : Buffer.byteLength(serialized, 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function fitSerializedString(value: string, maxBytes: number, maxLines: number): string {
  let rawBudget = Math.max(0, maxBytes);
  while (rawBudget > 0) {
    const candidate = truncateHead(value, { maxBytes: rawBudget, maxLines }).content;
    if (byteLength(candidate) <= maxBytes) return candidate;
    rawBudget = Math.floor(rawBudget * 0.75);
  }
  return '';
}

export function boundStructuredContent(
  structuredContent: Record<string, unknown> | undefined,
  maxBytes = MAX_DETAILS_BYTES,
): Record<string, unknown> | undefined {
  if (!structuredContent || byteLength(structuredContent) <= maxBytes) {
    return structuredContent;
  }

  const bounded: Record<string, unknown> = { ...structuredContent, truncated: true };
  if (typeof bounded.tree_markdown === 'string') {
    delete bounded.tree_markdown;
    bounded.tree_markdown_omitted = true;
  }

  const elements = Array.isArray(bounded.elements) ? bounded.elements : undefined;
  if (elements) {
    bounded.total_elements = elements.length;
    let keep = elements.length;
    while (keep > 0 && byteLength({ ...bounded, elements: elements.slice(0, keep) }) > maxBytes) {
      keep = Math.floor(keep / 2);
    }
    bounded.elements = elements.slice(0, keep);
  }

  if (byteLength(bounded) <= maxBytes) return bounded;

  if (maxBytes <= 512) {
    return { truncated: true, original_bytes: byteLength(structuredContent) };
  }

  const serialized = JSON.stringify(structuredContent, null, 2);
  let previewBudget = maxBytes - 512;
  while (previewBudget > 0) {
    const preview = fitSerializedString(serialized, previewBudget, DEFAULT_MAX_LINES);
    const candidate = {
      truncated: true,
      original_bytes: byteLength(structuredContent),
      preview,
    };
    if (byteLength(candidate) <= maxBytes) return candidate;
    previewBudget = Math.floor(previewBudget * 0.75);
  }
  return { truncated: true, original_bytes: byteLength(structuredContent) };
}

export function toPiToolResult(
  result: McpToolResult,
  toolName?: string,
  errorContext?: string | { notDispatched: string; recovery: string },
  originalArgs?: Record<string, unknown>,
): {
  content: PiToolContent[];
  details: Record<string, unknown> | undefined;
  isError?: boolean;
  structuredContent?: ReturnType<typeof agentToolErrorResult>['structuredContent'];
} {
  const refused = isExplicitRefusal(result.structuredContent);
  if (result.isError || refused) {
    const preflight = typeof errorContext === 'object' ? errorContext : undefined;
    const { textBlocks, nonJsonBlocks, textEnvelopes, incomplete } = readFailureText(
      result.content ?? [],
    );
    const failure = describeMcpError(
      'Computer tool',
      result,
      'The execution outcome is unknown. Read the current target state before retrying any action.',
    );
    const envelope = result.structuredContent ?? textEnvelopes[0];
    console.error(`[pi-computer-use] upstream tool failed (category=${failure.errorCategory})`);
    const failureMetadata = extractFailureMetadata(envelope);
    for (const textEnvelope of textEnvelopes) {
      if (textEnvelope === envelope) continue;
      const textMetadata = extractFailureMetadata(textEnvelope);
      if (!isAppliedEffect(failureMetadata.effect) && hasExecutionEffect(textMetadata.effect)) {
        failureMetadata.effect = textMetadata.effect;
      }
      if (!hasDelivery(failureMetadata.delivery) && hasDelivery(textMetadata.delivery)) {
        failureMetadata.delivery = textMetadata.delivery;
      }
    }
    const reportedEffect = failureMetadata.effect;
    const executionObserved =
      hasExecutionEffect(reportedEffect) || hasDelivery(failureMetadata.delivery);
    const explicitRefusal = refused || textEnvelopes.some(isExplicitRefusal);
    const outcomeUncertain = executionObserved || incomplete;
    if (outcomeUncertain && failureMetadata.effect === 'refused') {
      delete failureMetadata.effect;
    }
    let actionableRecovery: DriverRecovery | undefined;
    let cleanupRecovery: DriverRecovery | undefined;
    for (const record of [envelope, ...textEnvelopes.filter((item) => item !== envelope)]) {
      const recovery = driverFailureRecovery(record, textBlocks, toolName, originalArgs);
      if (
        toolName === 'end_session' &&
        (recovery?.code === 'session_cleanup_pending' ||
          recovery?.code === 'session_cleanup_partial')
      ) {
        cleanupRecovery = recovery;
        break;
      }
      if (!outcomeUncertain) {
        if (
          recovery?.code === actionableRecovery?.code &&
          recovery?.nextCall?.tool === 'browser_prepare' &&
          actionableRecovery?.nextCall?.tool === 'get_guide'
        ) {
          actionableRecovery = recovery;
        }
        actionableRecovery ??= recovery;
      }
    }
    if (!outcomeUncertain) {
      actionableRecovery ??= driverFailureRecovery(undefined, textBlocks, toolName, originalArgs);
    }
    actionableRecovery = cleanupRecovery ?? actionableRecovery;
    const rejected =
      !outcomeUncertain &&
      !cleanupRecovery &&
      (explicitRefusal ||
        actionableRecovery?.rejected === true ||
        Boolean(actionableRecovery?.reason));
    const candidateRecords = [envelope, ...textEnvelopes.filter((item) => item !== envelope)];
    const upstreamCode = candidateRecords
      .flatMap((record) => {
        const err = asRecord(record?.refusal) ?? asRecord(record?.error);
        return [err?.code, record?.code];
      })
      .find(
        (item): item is string =>
          typeof item === 'string' &&
          /^[a-z0-9_]{1,128}$/i.test(item) &&
          item !== 'tool_invocation_failed',
      );
    const code =
      actionableRecovery?.code ??
      (preflight
        ? 'driver_preflight_failed'
        : !outcomeUncertain && upstreamCode
          ? upstreamCode
          : rejected
            ? 'driver_request_refused'
            : failure.errorCategory === 'request_failed'
              ? 'driver_tool_failed'
              : failure.errorCategory);
    const rawUpstreamText = extractUpstreamFailureText(result, candidateRecords, nonJsonBlocks);
    const observation = structuredFieldLines(
      {
        effect: failureMetadata.effect,
        delivery: failureMetadata.delivery,
        escalation: failureMetadata.escalation,
      },
      '',
    ).join(' ');
    const baseReason = rawUpstreamText ?? actionableRecovery?.reason;
    const reason =
      baseReason && observation && !baseReason.includes(observation)
        ? `${baseReason} (${observation})`
        : (baseReason ?? (observation || undefined));
    const upstreamHint = typeof envelope?.hint === 'string' ? envelope.hint.trim() : undefined;
    const upstreamNextCall = envelope?.next_call;
    const allowUpstreamHint = !actionableRecovery && !preflight && rejected;
    const allowUpstreamNextCall =
      !actionableRecovery && !preflight && (rejected || isReadOnlyNextCall(upstreamNextCall));
    const suggestedUpstreamCall =
      allowUpstreamNextCall && upstreamNextCall !== undefined
        ? `Suggested call: ${JSON.stringify(upstreamNextCall)}`
        : undefined;
    const guidance =
      (outcomeUncertain && !cleanupRecovery
        ? [
            preflight?.recovery ?? 'Inspect the current target state before retrying any action.',
            suggestedUpstreamCall,
          ]
            .filter((part): part is string => Boolean(part))
            .join(' ')
        : [
            actionableRecovery?.recovery,
            allowUpstreamHint ? upstreamHint : undefined,
            actionableRecovery?.nextCall
              ? `Suggested call: ${JSON.stringify(actionableRecovery.nextCall)}`
              : suggestedUpstreamCall,
          ]
            .filter((part): part is string => Boolean(part))
            .join(' ')) || preflight?.recovery;
    const cleanupMessage =
      cleanupRecovery?.code === 'session_cleanup_pending'
        ? 'Cua Driver is still cleaning up the session.'
        : cleanupRecovery
          ? 'The Driver session ended, but some resources still need cleanup.'
          : undefined;
    const effectMessage =
      failureMetadata.effect === 'confirmed'
        ? 'Cua Driver reported a failure after confirming the action took effect.'
        : failureMetadata.effect === 'partial'
          ? 'Cua Driver reported that the action partially took effect.'
          : undefined;
    const message =
      preflight?.notDispatched ??
      cleanupMessage ??
      effectMessage ??
      (outcomeUncertain
        ? 'Cua Driver reported a failure, and the execution outcome is unknown.'
        : undefined) ??
      (typeof errorContext === 'string' ? errorContext : undefined) ??
      (rejected ? 'Cua Driver refused the request.' : failure.error);
    const stripSuppressedDetails = (target: Record<string, unknown>) => {
      if (actionableRecovery && !actionableRecovery.nextCall) {
        delete target.next_call;
      }
      if (!actionableRecovery && !rejected && !isReadOnlyNextCall(target.next_call)) {
        delete target.next_call;
      }
      if (!allowUpstreamHint) {
        delete target.hint;
      }
      if (preflight) {
        if (!actionableRecovery?.nextCall) delete target.next_call;
        delete target.effect;
        delete target.delivery;
        delete target.escalation;
      }
      if (outcomeUncertain) {
        if (!cleanupRecovery && !allowUpstreamNextCall) delete target.next_call;
        if (target.status === 'refused') delete target.status;
        if (target.effect === 'refused') delete target.effect;
      }
    };
    const sanitizedDetails = result.structuredContent ? { ...result.structuredContent } : undefined;
    if (sanitizedDetails) stripSuppressedDetails(sanitizedDetails);
    const boundedDetails = boundStructuredContent(sanitizedDetails);
    const metadata: Record<string, unknown> = {
      ...(boundedDetails ?? {}),
      ...(preflight ? {} : failureMetadata),
      ...(rejected ? { status: 'refused' } : {}),
      code,
      ...(actionableRecovery?.metadata ?? {}),
      ...(actionableRecovery?.nextCall ? { next_call: actionableRecovery.nextCall } : {}),
    };
    stripSuppressedDetails(metadata);
    const causeCode = upstreamCode ?? actionableRecovery?.code;
    return {
      ...agentToolErrorResult({
        code,
        message,
        ...(reason
          ? {
              cause: {
                source: 'Cua Driver',
                ...(causeCode ? { code: causeCode } : {}),
                message: reason,
              },
            }
          : {}),
        ...(guidance ? { recovery: guidance } : {}),
      }),
      details: { ...failure, error: message, ...metadata },
    };
  }
  const content: PiToolContent[] = [];
  const details = boundStructuredContent(result.structuredContent);
  const elementTokens = new Map<number, string>();
  if (toolName === 'get_window_state') {
    for (const element of asRecordArray(result.structuredContent?.elements)) {
      if (typeof element.element_index === 'number' && typeof element.element_token === 'string') {
        elementTokens.set(element.element_index, element.element_token);
      }
    }
  }
  const reservedEnrichment = fitSerializedString(
    toolName ? (buildEnrichment(toolName, result) ?? '') : '',
    ENRICHMENT_MAX_BYTES,
    ENRICHMENT_MAX_LINES,
  );
  const enrichmentBytes = reservedEnrichment ? byteLength(reservedEnrichment) : 0;
  const enrichmentLines = reservedEnrichment ? reservedEnrichment.split('\n').length + 1 : 0;
  let remainingBytes = Math.max(
    0,
    MAX_RESULT_BYTES - byteLength(details) - SERIALIZATION_OVERHEAD_BYTES - enrichmentBytes,
  );
  let remainingLines = DEFAULT_MAX_LINES - enrichmentLines;

  const textBlockOverhead = byteLength({ type: 'text', text: '' }) - byteLength('') + 1;
  let anyTextTruncatedOrSkipped = false;
  for (const item of result.content ?? []) {
    if (item.type === 'image' && item.data) {
      // Keep image blocks valid; Pi's image pipeline applies its own decode/resize
      // limits, while this budget covers the text + details context payload.
      content.push({ type: 'image', data: item.data, mimeType: item.mimeType ?? 'image/png' });
      continue;
    }
    if (item.type !== 'text' || !item.text) continue;
    if (remainingBytes <= textBlockOverhead || remainingLines <= 0) {
      anyTextTruncatedOrSkipped = true;
      continue;
    }
    remainingBytes -= textBlockOverhead;

    const rawText =
      toolName === 'analyze_screenshot'
        ? `[Vision analysis]\n> ${item.text.replace(/\r\n?|\n/g, '\n> ')}`
        : item.text;
    const sourceText = rawText.replace(
      /^([ \t]*- \[(\d+)\])(.*)$/gm,
      (row, prefix, index, rest) => {
        const token = elementTokens.get(Number(index));
        return token && !rest.includes(`element_token=${token}`)
          ? `${prefix} element_token=${token}${rest}`
          : row;
      },
    );
    const initial = truncateHead(sourceText, {
      maxBytes: remainingBytes,
      maxLines: remainingLines,
    });
    const needsTruncation = initial.truncated || byteLength(initial.content) > remainingBytes;
    if (needsTruncation) anyTextTruncatedOrSkipped = true;
    const noticeCandidate = needsTruncation
      ? `\n\n[pi-computer-use truncated output: ${initial.totalBytes} bytes, ${initial.totalLines} lines]`
      : '';
    const notice =
      remainingLines >= 3 && byteLength(noticeCandidate) <= remainingBytes ? noticeCandidate : '';
    const textBudget = Math.max(0, remainingBytes - byteLength(notice));
    const text = `${fitSerializedString(
      sourceText,
      textBudget,
      Math.max(1, remainingLines - (notice ? 2 : 0)),
    )}${notice}`;
    if (!text) continue;
    content.push({ type: 'text', text });
    remainingBytes -= byteLength(text);
    remainingLines -= text.split('\n').length + 1;
  }

  const shouldRecomputeEnrichment =
    (toolName === 'get_window_state' ||
      toolName === 'get_desktop_state' ||
      toolName === 'analyze_screenshot' ||
      toolName === 'launch_app') &&
    (anyTextTruncatedOrSkipped ||
      (Boolean(reservedEnrichment) && !isSmallText(joinTextContent(result.content ?? []))));
  const enrichment = shouldRecomputeEnrichment
    ? fitSerializedString(
        buildEnrichment(toolName!, result, joinTextContent(content)) ?? '',
        Math.min(ENRICHMENT_MAX_BYTES, remainingBytes + enrichmentBytes),
        Math.max(0, Math.min(ENRICHMENT_MAX_LINES, remainingLines + enrichmentLines)),
      )
    : reservedEnrichment;
  if (enrichment) {
    const block = { type: 'text' as const, text: enrichment };
    if (toolName === 'analyze_screenshot') content.unshift(block);
    else content.push(block);
  }

  if (content.length === 0) content.push({ type: 'text', text: 'Action executed.' });

  return {
    content,
    details,
    ...(result.isError ? { isError: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Model-visible enrichment.
//
// Pi only sends `content` (text + images) to the LLM; `details`
// (structuredContent) is TUI-only. The cua-driver places several fields the
// model needs to act — snapshot_id, list_windows records, degraded_reason —
// exclusively in structuredContent, so they are rendered into bounded text
// here. Enrichment is idempotent (skipped when the driver text already
// carries the field) and defensive (schema drift degrades to pass-through).
// ---------------------------------------------------------------------------

const ENRICHMENT_MAX_BYTES = 12 * 1024;
const ENRICHMENT_MAX_LINES = 240;
const LIST_WINDOWS_MAX_RECORDS = 20;
// Matches the tree-row format the cua-driver 0.28.x MCP text output emits
// ("- [N] <role> ..."). Undocumented upstream format; a false positive only
// suppresses the max_elements hint, which is safe by design.
const TREE_LINE = /^[ \t]*- \[\d+\]/m;

function asRecordArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null,
      )
    : [];
}

function windowRank(window: Record<string, unknown>): number {
  return (window.is_on_screen === true ? 2 : 0) + (window.on_current_space === true ? 1 : 0);
}

function formatWindowRecord(window: Record<string, unknown>): string | undefined {
  const windowId = window.window_id;
  if (typeof windowId !== 'number' && typeof windowId !== 'string') return undefined;
  const pid = typeof window.pid === 'number' ? String(window.pid) : '?';
  const app = typeof window.app_name === 'string' ? window.app_name : '?';
  const title =
    typeof window.title === 'string' && window.title ? ` "${window.title.slice(0, 40)}"` : '';
  const bounds =
    typeof window.bounds === 'object' && window.bounds !== null
      ? (window.bounds as Record<string, unknown>)
      : undefined;
  const geometry =
    bounds &&
    typeof bounds.x === 'number' &&
    typeof bounds.y === 'number' &&
    typeof bounds.width === 'number' &&
    typeof bounds.height === 'number'
      ? ` @${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}`
      : '';
  const flags = [
    window.is_on_screen ? 'on-screen' : 'off-screen',
    window.on_current_space === true
      ? 'current-space'
      : window.on_current_space === false
        ? 'other-space'
        : undefined,
  ]
    .filter(Boolean)
    .join(' ');
  return `window_id=${windowId} pid=${pid} ${app}${title}${geometry} ${flags}`.trim();
}

function structuredFieldLines(fields: Record<string, unknown>, existingText: string): string[] {
  if (
    existingText.includes(JSON.stringify(fields)) ||
    existingText.includes(JSON.stringify(fields, null, 2))
  )
    return [];
  const lines: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    let shortened = false;
    const rows = (Array.isArray(value) ? value : [value]).map((row) =>
      JSON.stringify(row, (name, field) => {
        const limit = key === 'outline' ? 512 : 120;
        if (
          ['name', 'title', 'label', 'text', 'value', 'url', 'outline'].includes(name || key) &&
          typeof field === 'string' &&
          field.length > limit
        ) {
          shortened = true;
          return `${field.slice(0, limit)} [truncated]`;
        }
        return field;
      }),
    );
    const text = rows.join('\n');
    const bounded = fitSerializedString(text, 3 * 1024, 40);
    const block = `${key}:\n${bounded}`;
    if (existingText.includes(block)) continue;
    lines.push(block);
    if (shortened || bounded !== text) {
      const hint =
        key === 'sessions'
          ? 'repeat list_sessions with a smaller limit; do not use next_cursor yet'
          : 'narrow the request before continuing through omitted results';
      lines.push(`[${key} truncated; ${hint}.]`);
    }
  }
  return lines;
}

function joinTextContent(items: readonly { type: string; text?: string }[]): string {
  return items
    .filter((item) => item.type === 'text')
    .map((item) => item.text ?? '')
    .join('\n');
}

function isSmallText(text: string): boolean {
  return byteLength(text) < ENRICHMENT_MAX_BYTES && text.split('\n').length < ENRICHMENT_MAX_LINES;
}

// A shortened ID would point at a different capture. Budget the whole block
// with the longer heading and all fields, regardless of text deduplication.
function captureIdLine(id: string): string {
  return `capture_id=${id} (source screenshot for pixel actions and visual parsing)`;
}

function usableCaptureId(sc: Record<string, unknown>): string | undefined {
  const id = sc.capture_id;
  if (typeof id !== 'string' || id.length > ENRICHMENT_MAX_BYTES || !id.trim() || /[\r\n]/.test(id))
    return;
  const block = [
    '[pi-computer-use model-visible]',
    ...screenshotProvenanceLines(sc, ''),
    captureIdLine(id),
  ];
  return byteLength(block.join('\n')) <= ENRICHMENT_MAX_BYTES ? id : undefined;
}

export function pickScreenshotProvenance(
  sc: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const provenance: Record<string, unknown> = {};
  if (!sc) return provenance;
  const id = usableCaptureId(sc);
  if (id) provenance.capture_id = id;
  if (isPositiveId(sc.screenshot_width) && isPositiveId(sc.screenshot_height)) {
    provenance.screenshot_width = sc.screenshot_width;
    provenance.screenshot_height = sc.screenshot_height;
  }
  if (isPositiveFinite(sc.screenshot_scale)) provenance.screenshot_scale = sc.screenshot_scale;
  if (isPositiveFinite(sc.frame_scale)) provenance.frame_scale = sc.frame_scale;
  if (isPositiveId(sc.screenshot_original_width)) {
    provenance.screenshot_original_width = sc.screenshot_original_width;
  }
  if (sc.screenshot_composited === true) provenance.screenshot_composited = true;
  return provenance;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function screenshotProvenanceLines(sc: Record<string, unknown>, visibleText: string): string[] {
  const lines: string[] = [];
  const missingExtras: string[] = [];
  if (
    isPositiveFinite(sc.screenshot_scale) &&
    !hasVisibleField(visibleText, 'screenshot_scale', sc.screenshot_scale) &&
    !new RegExp(
      `(?:(?:^|[\\s(])@\\s*|\\b(?:screenshot_)?scale=)${escapeRegex(String(sc.screenshot_scale))}x(?![\\d.])\\b`,
    ).test(visibleText)
  ) {
    missingExtras.push(`scale=${sc.screenshot_scale}x`);
  }
  if (
    isPositiveFinite(sc.frame_scale) &&
    !hasVisibleField(visibleText, 'frame_scale', sc.frame_scale)
  ) {
    missingExtras.push(`frame_scale=${sc.frame_scale}`);
  }
  if (
    isPositiveId(sc.screenshot_original_width) &&
    !hasVisibleField(visibleText, 'screenshot_original_width', sc.screenshot_original_width) &&
    !hasVisibleField(visibleText, 'original_width', sc.screenshot_original_width)
  ) {
    missingExtras.push(`original_width=${sc.screenshot_original_width}`);
  }

  let dimsMissing = false;
  let dims = '';
  if (isPositiveId(sc.screenshot_width) && isPositiveId(sc.screenshot_height)) {
    dims = `${sc.screenshot_width}x${sc.screenshot_height}`;
    const dimsPattern = new RegExp(`(?<!\\d)${sc.screenshot_width}x${sc.screenshot_height}(?!\\d)`);
    dimsMissing =
      !dimsPattern.test(visibleText) &&
      !(
        hasVisibleField(visibleText, 'screenshot_width', sc.screenshot_width) &&
        hasVisibleField(visibleText, 'screenshot_height', sc.screenshot_height)
      );
  }

  if (dimsMissing) {
    lines.push(
      missingExtras.length > 0
        ? `screenshot_dimensions=${dims} (${missingExtras.join(', ')})`
        : `screenshot_dimensions=${dims}`,
    );
  } else if (missingExtras.length > 0) {
    lines.push(`screenshot_scale_info: ${missingExtras.join(', ')}`);
  }

  const warning =
    'screenshot_composited=true (warning: composited desktop capture may include overlapping windows)';
  if (sc.screenshot_composited === true && !visibleText.includes(warning)) lines.push(warning);
  return lines;
}

function hasVisibleCaptureId(text: string, captureId: string): boolean {
  for (const match of text.matchAll(
    /(?:\bcapture_id\s*[=:]\s*|"capture_id"\s*:\s*)(?:"([^"\r\n]+)"|([^\s"',;)}\]]+))/g,
  )) {
    const token = match[1] ?? match[2]?.replace(/\.+$/, '');
    if (token === captureId) return true;
  }
  return false;
}

function hasVisibleField(text: string, key: string, value: number | boolean): boolean {
  const literal = escapeRegex(String(value));
  const tail = typeof value === 'number' ? '(?![\\d.])\\b' : '\\b';
  return new RegExp(`(?:\\b${key}\\s*[=:]\\s*|"${key}"\\s*:\\s*)${literal}${tail}`).test(text);
}

function buildEnrichment(
  toolName: string,
  result: McpToolResult,
  retainedText?: string,
): string | undefined {
  const sc = result.structuredContent;
  if (!sc || typeof sc !== 'object') return undefined;
  const originalText = joinTextContent(result.content ?? []);
  // Only suppress existing enrichments when the original text is small enough to survive truncation.
  const existingText = isSmallText(originalText) ? originalText : '';
  // Post-truncation deduplication for ui_tree_revision and self_activation_suppressed
  // checks what actually survived in content without changing existing tool behavior.
  // Generated analysis is never evidence that a Driver field was delivered.
  const visibleFieldText = toolName === 'analyze_screenshot' ? '' : (retainedText ?? existingText);
  const parts = structuredFieldLines(
    {
      effect: sc.effect,
      delivery: sc.delivery,
      escalation: sc.escalation,
      evidence: sc.evidence,
      hint: sc.hint,
      next_call: sc.next_call,
    },
    existingText,
  );

  if (!result.isError) {
    switch (toolName) {
      case 'launch_app': {
        if (typeof sc.self_activation_suppressed === 'boolean') {
          const suppressed = sc.self_activation_suppressed;
          if (!hasVisibleField(visibleFieldText, 'self_activation_suppressed', suppressed)) {
            parts.push(
              suppressed
                ? 'self_activation_suppressed=true'
                : 'self_activation_suppressed=false (launched app took foreground focus; pause work in that app and notify the user)',
            );
          }
        }
        break;
      }
      case 'browser_prepare': {
        const lifecycle = asRecord(sc.lifecycle);
        const idleSeconds = lifecycle?.idle_expires_in_seconds;
        parts.push(
          ...structuredFieldLines(
            {
              prepared_pid: sc.prepared_pid,
              attachment: sc.attachment,
              side_effects: sc.side_effects,
              lifecycle:
                lifecycle?.owner === 'session' &&
                typeof idleSeconds === 'number' &&
                Number.isSafeInteger(idleSeconds) &&
                idleSeconds >= 0 &&
                typeof lifecycle.process_ends_with_session === 'boolean' &&
                typeof lifecycle.profile_persists_after_session === 'boolean'
                  ? {
                      owner: lifecycle.owner,
                      idle_expires_in_seconds: idleSeconds,
                      process_ends_with_session: lifecycle.process_ends_with_session,
                      profile_persists_after_session: lifecycle.profile_persists_after_session,
                    }
                  : undefined,
            },
            existingText,
          ),
        );
        break;
      }
      case 'browser_dialog':
        parts.push(
          ...structuredFieldLines(
            { dialog_id: sc.dialog_id, present: sc.present, kind: sc.kind },
            existingText,
          ),
        );
        break;
      case 'install_extension':
        parts.push(
          ...structuredFieldLines(
            {
              version: sc.version,
              target: sc.target,
              publisher: sc.publisher,
              trust: sc.trust,
              license: sc.license,
              license_notices: sc.license_notices,
              source: sc.source,
              corresponding_source: sc.corresponding_source,
              download_size: sc.download_size,
              installed_size: sc.installed_size,
              destination: sc.destination,
              authorization: sc.authorization,
              installed: sc.installed,
              installed_version: sc.installed_version,
            },
            existingText,
          ),
        );
        break;
      case 'parse_visual_regions':
        parts.push(
          ...structuredFieldLines(
            { capture: sc.capture, warnings: sc.warnings, regions: sc.regions },
            existingText,
          ),
        );
        break;
      case 'list_sessions':
        parts.push(
          ...structuredFieldLines(
            { next_cursor: sc.next_cursor, sessions: sc.sessions },
            existingText,
          ),
        );
        break;
      case 'get_session':
      case 'get_session_state':
      case 'get_config':
      case 'get_agent_cursor_state':
      case 'verify_state':
        parts.push(...structuredFieldLines(sc, `${existingText}\n${parts.join('\n')}`));
        break;
    }
  }

  if (toolName === 'get_browser_state') {
    if (typeof sc.target_id === 'string' && !existingText.includes(`target_id=${sc.target_id}`)) {
      parts.push(`target_id=${sc.target_id}`);
    }
    if (sc.mode === 'snapshot') {
      parts.push(
        ...structuredFieldLines(
          {
            tab_id: sc.tab_id,
            snapshot_id: sc.snapshot_id,
            snapshot: sc.snapshot,
            truncated: sc.truncated,
            oopif: sc.oopif,
            screenshot: sc.screenshot,
            refs: sc.refs,
            content_refs: sc.content_refs,
            outline: sc.outline,
          },
          existingText,
        ),
      );
    }
    const tabs = asRecordArray(sc.tabs).sort(
      (a, b) => Number(b.active === true) - Number(a.active === true),
    );
    for (const tab of tabs) {
      if (typeof tab.tab_id !== 'string' || existingText.includes(`tab_id=${tab.tab_id}`)) continue;
      const title = typeof tab.title === 'string' ? tab.title.slice(0, 120) : '';
      const url = typeof tab.url === 'string' ? tab.url.slice(0, 200) : '';
      parts.push(
        `tab_id=${tab.tab_id} title=${JSON.stringify(title)} url=${JSON.stringify(url)} active=${tab.active === true}`,
      );
    }
  }

  if (
    toolName === 'get_window_state' ||
    toolName === 'get_desktop_state' ||
    toolName === 'analyze_screenshot'
  ) {
    const capture = screenshotProvenanceLines(sc, visibleFieldText);
    const id = usableCaptureId(sc);
    if (id && !hasVisibleCaptureId(visibleFieldText, id)) capture.push(captureIdLine(id));
    parts.unshift(...capture);
  }

  if (toolName === 'get_window_state') {
    const snapshotId = typeof sc.snapshot_id === 'string' ? sc.snapshot_id : undefined;
    if (snapshotId && !existingText.includes(`snapshot_id=${snapshotId}`)) {
      parts.push(`snapshot_id=${snapshotId} (use element_token for element addressing)`);
    }
    const uiTreeRevision =
      typeof sc.ui_tree_revision === 'number' &&
      Number.isSafeInteger(sc.ui_tree_revision) &&
      sc.ui_tree_revision >= 0
        ? sc.ui_tree_revision
        : undefined;
    if (
      uiTreeRevision !== undefined &&
      !hasVisibleField(visibleFieldText, 'ui_tree_revision', uiTreeRevision)
    ) {
      parts.push(
        `ui_tree_revision=${uiTreeRevision} (pass to supported actions to guard against stale UI state)`,
      );
    }
    if (sc.degraded === true || typeof sc.degraded_reason === 'string') {
      const reason = typeof sc.degraded_reason === 'string' ? sc.degraded_reason : 'unknown';
      if (!existingText.includes(`degraded_reason=${reason}`)) {
        const hint =
          reason === 'screen_locked'
            ? 'wake and unlock the Mac, then retry; do not send foreground input to the lock screen'
            : 'consult the tool description or get_guide for recovery before retrying';
        parts.push(`degraded_reason=${reason} - ${hint}`);
      }
    }
    const elementCount = typeof sc.element_count === 'number' ? sc.element_count : undefined;
    const elements = asRecordArray(sc.elements);
    if (
      !TREE_LINE.test(originalText) &&
      !(typeof sc.tree_diff === 'string' && sc.tree_diff.trim()) &&
      ((elementCount !== undefined && elementCount > 0) || elements.length > 0)
    ) {
      parts.push(
        'AX tree is not in the text above (large or TUI-only payload). Re-run get_window_state with max_elements:300-400 to include a bounded tree.',
      );
    }
  } else if (toolName === 'list_windows') {
    const windows = asRecordArray(sc.windows);
    if (windows.length > 0 && !existingText.includes('window_id=')) {
      const lines = windows
        .map((window, index) => ({ window, index }))
        .sort((a, b) => windowRank(b.window) - windowRank(a.window) || a.index - b.index)
        .slice(0, LIST_WINDOWS_MAX_RECORDS)
        .map(({ window }) => formatWindowRecord(window))
        .filter((line): line is string => line !== undefined);
      if (lines.length > 0) {
        parts.push(`window records (top ${lines.length} of ${windows.length}, on-screen first):`);
        parts.push(...lines);
      }
    }
  }

  const heading =
    toolName === 'analyze_screenshot' ? 'Cua Driver capture' : 'pi-computer-use model-visible';
  return parts.length > 0 ? `[${heading}]\n${parts.join('\n')}` : undefined;
}

function extractFailureMetadata(value: Record<string, unknown> = {}): Record<string, unknown> {
  const pick = (item: unknown, allowed: string[]) =>
    typeof item === 'string' && allowed.includes(item) ? item : undefined;
  const delivery = value.delivery as { mode?: unknown; delivered_count?: unknown } | undefined;
  const escalation = asRecord(value.escalation);
  const metadata: Record<string, unknown> = {
    effect: pick(value.effect, [
      'confirmed',
      'partial',
      'unverifiable',
      'suspected_noop',
      'refused',
    ]),
    delivery: {
      mode: pick(delivery?.mode, ['background', 'foreground', 'not_applicable', 'unknown']),
      ...(typeof delivery?.delivered_count === 'number' &&
      Number.isSafeInteger(delivery.delivered_count) &&
      delivery.delivered_count >= 0
        ? { delivered_count: delivery.delivered_count }
        : {}),
    },
    escalation: {
      target: pick(escalation?.target, ['pixel', 'foreground', 'page', 'session']),
      recommended: pick(escalation?.recommended, ['foreground', 'page', 'px', 'ax']),
      reason: pick(escalation?.reason, [
        'route_unavailable',
        'delivery_failed',
        'effect_unconfirmed',
        'suspected_noop',
        'permission_required',
      ]),
    },
  };
  for (const [key, item] of Object.entries(metadata)) {
    if (
      item === undefined ||
      (item &&
        typeof item === 'object' &&
        Object.values(item).every((field) => field === undefined))
    )
      delete metadata[key];
  }
  return metadata;
}

// Cua Driver's browser refusal codes and local guidance for messages that may contain private data.
const BROWSER_RECOVERY_HINTS: Record<string, string> = {
  background_unavailable:
    'The requested operation cannot run in the background. Use an available background route or ask for approval before bringing the browser to the foreground.',
  browser_action_unavailable:
    'The requested action is unavailable for this browser reference. Refresh the snapshot and select a reference that supports the action.',
  browser_binding_ambiguous:
    'The window matched more than one browser target. Recheck which native window is intended and continue only once it binds to a single target.',
  browser_ref_stale:
    'Refresh the page snapshot with computer_use_get_browser_state, keeping the same target, tab, and session. Omit the old continuation and scope_ref. Use newly returned refs before retrying the action.',
  browser_binding_stale:
    'Rediscover the browser target and tab with computer_use_get_browser_state using the intended native pid/window_id. Do not reuse the stale target or tab identifiers.',
  browser_consent_revoked:
    'Browser consent was revoked. Obtain authorization again before attempting to attach or act.',
  browser_endpoint_owner_mismatch:
    'Cua Driver could not verify that the DevTools endpoint belongs to the requested process. Rediscover the intended window before binding again.',
  browser_tab_required:
    'Use the tab_id from a prior bind for this target in the same session. If it is unavailable, call computer_use_get_browser_state with pid and window_id in that session, then use the returned target_id and tab_id.',
  browser_tab_not_found:
    'Rediscover the browser target and tab with computer_use_get_browser_state using the intended native pid/window_id. Do not reuse the stale target or tab identifiers.',
  browser_input_incomplete:
    'Some text may already have been entered. Inspect the current field value before sending more text; do not automatically repeat the full input.',
  browser_input_trust_unavailable:
    'The requested trusted input route is unavailable. Inspect the target and use only an input route explicitly authorized for this task.',
  browser_origin_outside_scope:
    'The current page is outside the approved scope. Stop browser input until the intended origin is authorized.',
  browser_reconnect_exhausted:
    'Cua Driver could not reconnect to the browser. Inspect the current browser state and bind again if the browser is available.',
  browser_route_unavailable:
    'Cua Driver could not use a browser route for this request. Check the intended browser and use computer_use_get_guide with topic=browser for setup guidance.',
  browser_wrong_target_refused:
    'Cua Driver could not verify the intended browser target. Rediscover it using the correct native pid and window_id before acting.',
};

const SAFE_MISSING_TAB_REASONS = [
  'snapshot mode requires a tab_id from a prior bind',
  'this operation requires an explicit tab_id from get_browser_state',
];

const TARGET_ID_RECOVERY =
  'Reuse the target_id and tab_id returned by the previous bind in the same session. To bind a window, call computer_use_get_browser_state with pid and window_id.';

const DRIVER_RECOVERY_HINTS: Record<string, string> = {
  invalid_cursor: 'Call computer_use_list_sessions without cursor to restart the listing.',
  invalid_limit:
    'Omit limit or use an integer within the range declared by computer_use_list_sessions.',
  session_not_started:
    'Check the session label. To start a new session, call computer_use_start_session with that label, or omit it for an unnamed session.',
  window_id_not_found:
    'The window ID is no longer available. Call computer_use_list_windows in the same session to find a current window ID before retrying.',
  window_owner_pid_mismatch:
    'The window belongs to a different process. Call computer_use_list_windows to confirm its owner before reading the window again.',
  stale_element_token:
    'The element token is stale. Call computer_use_get_window_state for the intended window in the same session, then use its fresh element_token.',
  stale_revision:
    'The UI tree changed since the observed ui_tree_revision, so the action was refused before input. Re-read the window with computer_use_get_window_state (use since:"latest" for the same query and limits), reselect the target, and pass the new element_token and ui_tree_revision.',
  session_ended:
    'The Driver session has ended. Call computer_use_start_session with the same session label to restart it. For an unnamed session, omit the label.',
  session_cleanup_pending:
    'Session cleanup is still in progress. Call computer_use_end_session again for the same session to confirm it finished.',
  session_cleanup_partial:
    'The session ended and some resources still need cleanup. Call computer_use_end_session again for the same session to retry cleanup.',
};

const DRIVER_PRE_EXECUTION_REFUSALS = new Set([
  'invalid_cursor',
  'invalid_limit',
  'session_not_started',
  'window_id_not_found',
  'window_owner_pid_mismatch',
  'stale_element_token',
  'stale_revision',
  'session_ended',
]);

type DriverRecovery = {
  code: string;
  recovery: string;
  reason?: string;
  rejected?: boolean;
  nextCall?: { tool: string; arguments: Record<string, unknown> };
  metadata?: Record<string, unknown>;
};

function extractUpstreamFailureText(
  result: McpToolResult,
  candidateRecords: readonly (Record<string, unknown> | undefined)[],
  nonJsonBlocks: readonly string[],
): string | undefined {
  if (nonJsonBlocks.length > 0) {
    return truncateUtf8Bytes(nonJsonBlocks.join('\n'), 4096) || undefined;
  }

  for (const record of candidateRecords) {
    if (!record) continue;
    const upstreamError = asRecord(record.refusal) ?? asRecord(record.error);
    const rawCode =
      typeof upstreamError?.code === 'string' && upstreamError.code.trim()
        ? upstreamError.code.trim()
        : typeof record.code === 'string' && record.code.trim()
          ? record.code.trim()
          : undefined;
    const rawMessage =
      typeof upstreamError?.message === 'string' && upstreamError.message.trim()
        ? upstreamError.message.trim()
        : typeof record.error === 'string' && record.error.trim()
          ? record.error.trim()
          : typeof record.message === 'string' && record.message.trim()
            ? record.message.trim()
            : undefined;
    if (rawMessage) {
      if (isExplicitRefusal(record) && rawCode) {
        return truncateUtf8Bytes(`refused (${rawCode}): ${rawMessage}`, 4096) || undefined;
      }
      return (
        truncateUtf8Bytes(rawCode ? `${rawCode}: ${rawMessage}` : rawMessage, 4096) || undefined
      );
    }
  }

  return extractMcpErrorText(result, 4096);
}

function readFailureText(content: NonNullable<McpToolResult['content']>) {
  const maxBlocks = 4;
  const maxJsonChars = 64 * 1024;
  const blocks = content
    .slice(0, maxBlocks)
    .filter((item) => item.type === 'text')
    .map((item) => item.text ?? '');
  let unread = 0;
  const textEnvelopes: Record<string, unknown>[] = [];
  const nonJsonBlocks: string[] = [];
  for (const block of blocks) {
    const trimmed = block.trim();
    if (block.length > maxJsonChars) {
      unread++;
      if (trimmed) nonJsonBlocks.push(trimmed.slice(0, 4096));
    } else if (trimmed.startsWith('{')) {
      const record = parseFailureRecord(trimmed);
      if (record) textEnvelopes.push(record);
      else {
        unread++;
        nonJsonBlocks.push(trimmed.slice(0, 4096));
      }
    } else if (trimmed) {
      nonJsonBlocks.push(trimmed.slice(0, 4096));
    }
  }
  // Retain support for a single JSON object split across multiple blocks.
  if (
    unread &&
    !textEnvelopes.length &&
    blocks.length > 1 &&
    blocks.reduce((size, block) => size + block.length + 1, 0) <= maxJsonChars
  ) {
    const record = parseFailureRecord(blocks.join('\n'));
    if (record) {
      textEnvelopes.push(record);
      nonJsonBlocks.length = 0;
      unread = 0;
    }
  }
  return {
    textBlocks: blocks.map((block) => block.slice(0, 4096)),
    nonJsonBlocks,
    textEnvelopes,
    incomplete: unread > 0 || content.length > maxBlocks,
  };
}

function parseFailureRecord(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function isExplicitRefusal(envelope?: Record<string, unknown>): boolean {
  return envelope?.status === 'refused' || envelope?.effect === 'refused';
}

function isAppliedEffect(effect: unknown): effect is 'confirmed' | 'partial' {
  return effect === 'confirmed' || effect === 'partial';
}

function hasExecutionEffect(effect: unknown): boolean {
  return isAppliedEffect(effect) || effect === 'unverifiable' || effect === 'suspected_noop';
}

function hasDelivery(delivery: unknown): boolean {
  const count = asRecord(delivery)?.delivered_count;
  return typeof count === 'number' && count > 0;
}

function isMissingId(value: unknown): boolean {
  return value === undefined || value === '';
}

function driverFailureRecovery(
  root: Record<string, unknown> | undefined,
  textBlocks: readonly string[],
  toolName?: string,
  originalArgs?: Record<string, unknown>,
): DriverRecovery | undefined {
  const error = asRecord(root?.refusal) ?? asRecord(root?.error);
  const session = originalArgs?.session;
  const validSession =
    session === undefined || (typeof session === 'string' && session.length <= 1024);
  // Match only fixed missing-argument diagnostics used by snapshots and
  // dialog inspection. Other authorization failures retain their refusal.
  if (
    (toolName === 'get_browser_state' || toolName === 'browser_dialog') &&
    root?.status === 'refused' &&
    error?.code === 'authorization_host_failed'
  ) {
    if (
      isMissingId(session) &&
      error.message === 'the browser operation requires an explicit session'
    ) {
      return {
        code: 'browser_session_required',
        reason: 'The browser operation requires an explicit session.',
        recovery: 'Pass the same authorized named session used to bind the browser.',
      };
    }
    if (
      isMissingId(originalArgs?.tab_id) &&
      error.message === 'the browser operation requires an exact tab_id'
    ) {
      return {
        code: 'browser_tab_required',
        reason: 'The browser operation requires an exact tab_id.',
        recovery: BROWSER_RECOVERY_HINTS.browser_tab_required!,
      };
    }
    if (
      isMissingId(originalArgs?.target_id) &&
      error.message === 'the browser operation requires an exact target_id'
    ) {
      return {
        code: 'browser_target_required',
        reason: 'The browser operation requires an exact target_id.',
        recovery: TARGET_ID_RECOVERY,
      };
    }
  }
  // Driver 0.65 wraps these pre-execution checks in a generic invocation error.
  // Match only fixed diagnostics from read tools and explain the intended call.
  if (
    root?.code === 'tool_invocation_failed' &&
    (toolName === 'get_browser_state' || toolName === 'get_window_state')
  ) {
    const field = textBlocks.includes('Missing required integer field: pid')
      ? 'pid'
      : textBlocks.includes('Missing required integer field: window_id')
        ? 'window_id'
        : undefined;
    if (field && originalArgs?.[field] === undefined) {
      if (
        toolName === 'get_browser_state' &&
        typeof originalArgs?.tab_id === 'string' &&
        !originalArgs.target_id
      ) {
        return {
          code: 'browser_target_required',
          reason: 'A browser snapshot requires target_id together with tab_id.',
          recovery: TARGET_ID_RECOVERY,
        };
      }
      return {
        code: 'invalid_arguments',
        reason: `Window binding or inspection requires ${field}.`,
        recovery:
          'Call computer_use_list_windows to find the intended window, then pass its pid and window_id.',
      };
    }
  }
  const nativeCode = [error?.code, root?.code].find(
    (item): item is string =>
      typeof item === 'string' && Object.hasOwn(DRIVER_RECOVERY_HINTS, item),
  );
  // Some MCP proxies put the known session refusal inside a generic invocation failure.
  const wrappedSessionEnded =
    root?.code === 'tool_invocation_failed' &&
    typeof session === 'string' &&
    validSession &&
    toolName !== undefined &&
    textBlocks.some((text) =>
      text
        .split(/\r?\n/)
        .includes(
          `session has ended; tool call '${toolName}' was rejected. Call start_session with session '${session}' to start it again, or use a new session label.`,
        ),
    );
  if (nativeCode || wrappedSessionEnded) {
    const code = nativeCode ?? 'session_ended';
    const recovery = DRIVER_RECOVERY_HINTS[code]!;
    if (code === 'window_owner_pid_mismatch' && toolName === 'get_window_state') {
      const ownerPid = root?.owner_pid;
      const windowId = originalArgs?.window_id;
      if (isPositiveId(ownerPid) && isPositiveId(windowId) && root?.window_id === windowId) {
        const basicRead =
          validSession &&
          Object.keys(originalArgs ?? {}).every((key) =>
            ['pid', 'window_id', 'session'].includes(key),
          );
        return {
          code,
          recovery: `Window ${windowId} belongs to PID ${ownerPid}. Repeat computer_use_get_window_state with that PID, keeping the same window ID, session and read options.`,
          rejected: true,
          metadata: { owner_pid: ownerPid },
          ...(basicRead
            ? {
                nextCall: {
                  tool: 'get_window_state',
                  arguments: {
                    pid: ownerPid,
                    window_id: windowId,
                    ...(typeof session === 'string' ? { session } : {}),
                  },
                },
              }
            : {}),
        };
      }
    }
    if (code === 'session_cleanup_pending' || code === 'session_cleanup_partial') {
      return {
        code,
        recovery,
        metadata: {
          ...(typeof root?.cleanup_complete === 'boolean'
            ? { cleanup_complete: root.cleanup_complete }
            : {}),
          ...(typeof root?.cleanup_in_progress === 'boolean'
            ? { cleanup_in_progress: root.cleanup_in_progress }
            : {}),
        },
      };
    }
    return {
      code,
      recovery,
      rejected: DRIVER_PRE_EXECUTION_REFUSALS.has(code),
    };
  }
  if (
    toolName !== 'get_browser_state' &&
    toolName !== 'page' &&
    !toolName?.startsWith('browser_')
  ) {
    return undefined;
  }
  const code = [
    error?.code,
    root?.code,
    ...(!root
      ? textBlocks.map((text) => text.match(/^(?:Error:\s*)?(browser_[a-z_]+)\b/)?.[1])
      : []),
  ].find(
    (item): item is string =>
      typeof item === 'string' &&
      (item === 'browser_requires_setup' ||
        item === 'browser_consent_required' ||
        Object.hasOwn(BROWSER_RECOVERY_HINTS, item)),
  );
  if (!code) return undefined;
  if (Object.hasOwn(BROWSER_RECOVERY_HINTS, code)) {
    const hint =
      code === 'background_unavailable' && toolName === 'browser_prepare'
        ? 'Read the intended window with computer_use_get_window_state and use the accessibility tree with computer_use_set_value or computer_use_click and a fresh element_token. If the page controls are unavailable, ask for approval before bringing the browser to the foreground.'
        : BROWSER_RECOVERY_HINTS[code];
    const reason =
      code === 'browser_tab_required'
        ? SAFE_MISSING_TAB_REASONS.find((candidate) => candidate === error?.message)
        : undefined;
    return { code, recovery: hint!, ...(reason ? { reason: `refused (${code}): ${reason}` } : {}) };
  }
  const detail = asRecord(root?.detail) ?? asRecord(error?.detail);
  const next = asRecord(detail?.next_call) ?? asRecord(root?.next_call);
  const args = asRecord(next?.arguments);
  const pid = args?.pid;
  const windowId = args?.window_id;
  const existing = asRecord(args?.strategy)?.kind === 'existing_profile';
  const nextCall =
    next?.tool === 'browser_prepare' &&
    existing &&
    isPositiveId(pid) &&
    isPositiveId(windowId) &&
    validSession
      ? {
          tool: 'browser_prepare',
          arguments: {
            pid,
            window_id: windowId,
            strategy: { kind: 'existing_profile' },
            ...(session !== undefined ? { session } : {}),
          },
        }
      : { tool: 'get_guide', arguments: { topic: 'browser' } };
  return {
    code,
    nextCall,
    recovery: `Browser inspection needs setup. With the required authorization, call computer_use_browser_prepare for the intended pid/window_id, keeping the same session and strategy {"kind":"existing_profile"}, then retry inspection. Use computer_use_get_guide with topic=browser if authorization or target IDs are unavailable.`,
  };
}
