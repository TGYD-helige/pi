/**
 * Desktop task set for the pi-computer-use L3 (task-completion) eval.
 *
 * Driven through the real `pi` CLI. Unlike browser tasks (URL-driven), desktop
 * tasks are app-driven: the agent must launch/target a real macOS app by
 * pid + window_id and drive its AX tree. Seeds are built-in system apps so
 * results are deterministic and offline — the default is Calculator
 * (com.apple.calculator): launch → read/click buttons → read the display.
 *
 * Success is decided by `check(ctx)` over the run transcript (the model's final
 * answer plus structured tool results). Tasks that can't be reduced to a match
 * omit `check` and defer to judge-llm.ts; every task still sets `gold` for that
 * fallback.
 *
 * REQUIRES a real macOS desktop session with Accessibility + Screen Recording
 * granted to the process running the eval. Cannot run headless / in CI.
 */

/** Default computer_use tool allowlist covering launch → inspect → act → read. */
export const DEFAULT_COMPUTER_TOOLS =
  'computer_use_launch_app,computer_use_list_windows,computer_use_get_window_state,computer_use_click,computer_use_type_text,computer_use_press_key,computer_use_get_accessibility_tree';

export interface DesktopToolResult {
  index?: number;
  toolName: string;
  text: string;
  isError: boolean;
  startedAtMs?: number;
  endedAtMs?: number;
}

export interface DesktopToolSequenceEntry {
  index: number;
  toolName: string;
  isError: boolean;
  startedAtMs?: number;
  endedAtMs?: number;
}

export interface DesktopCheckContext {
  answer: string;
  observed: string;
  toolResults?: readonly DesktopToolResult[];
  /** Independently verified receipt count for interrupted-submission tasks. */
  receiptCount?: number;
  /** Authoritative submission ledger snapshot taken at the takeover boundary (before resume). */
  beforeResumeSubmissions?: readonly string[];
  /** Authoritative submission ledger snapshot taken after the resume turn finishes. */
  afterResumeSubmissions?: readonly string[];
  /** Expected recipient value recorded in the authoritative submission ledger. */
  expectedRecipient?: string;
  /** Per-run receipt identifier issued by the takeover fixture for the pre-takeover submission. */
  expectedReceiptId?: string;
  /** Wall-clock timestamp (ms) when the takeover fixture received the pre-takeover POST. */
  firstSubmissionAtMs?: number;
  /** Tool results observed during the pre-takeover turn (before user takeover). */
  preResumeToolResults?: readonly DesktopToolResult[];
  /** Full ordered tool sequence from the pre-takeover turn, preserved across text trimming. */
  preResumeToolSequence?: readonly DesktopToolSequenceEntry[];
  /**
   * Tool results observed strictly after explicit user resumption (or use
   * `resumeAfterIndex` to slice `toolResults` after the pre-takeover turn).
   */
  postResumeToolResults?: readonly DesktopToolResult[];
  /** Full ordered tool sequence from the post-resume turn, preserved across text trimming. */
  postResumeToolSequence?: readonly DesktopToolSequenceEntry[];
  /** 0-based count of pre-resume entries in `toolResults` to skip when checking post-resume reads. */
  resumeAfterIndex?: number;
}

export interface DesktopTask {
  id: string;
  /** Bundle id the agent should launch/target first. */
  bundleId: string;
  /** Human-readable app name (used in the instruction). */
  appName: string;
  /** Natural-language goal handed to the model. */
  instruction: string;
  /** Comma-separated `--tools` allowlist. Defaults to DEFAULT_COMPUTER_TOOLS. */
  tools?: string;
  /**
   * Deterministic success predicate over the lowercased final answer, the
   * lowercased concatenated tool outputs, and structured tool execution results.
   * Omit to defer to the LLM judge.
   */
  check?: (ctx: DesktopCheckContext) => boolean;
  /** Gold string for the judge-llm.ts fallback. Always set. */
  gold: string;
}

const READ_TOOLS = new Set([
  'computer_use_get_window_state',
  'computer_use_get_accessibility_tree',
]);

const WRITE_TOOLS = new Set([
  'computer_use_click',
  'computer_use_double_click',
  'computer_use_right_click',
  'computer_use_type_text',
  'computer_use_set_value',
  'computer_use_press_key',
  'computer_use_hotkey',
  'computer_use_drag',
  'computer_use_run_steps',
  'computer_use_run_script',
]);

function isIncrementalDiff(text: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  if (
    lines.some(
      (line) =>
        /\bdiff_since\b/i.test(line) ||
        /^since\s+\S+:\s+\d+\s+added,\s+\d+\s+changed,\s+\d+\s+removed/i.test(line) ||
        /^no change since\b/i.test(line) ||
        /^changes? since\b/i.test(line) ||
        /^reindexed:/i.test(line),
    )
  ) {
    return true;
  }
  return lines.some((line) => /^[+~]\s+(?:\[\d+\]|AX[A-Za-z]+)/.test(line));
}

export function extractTreeRows(text: string): string[] {
  const diffMode = isIncrementalDiff(text);
  const rows: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // In incremental `since` diffs, `- ...` denotes a removed row, not a live bullet.
    if (diffMode && /^-\s+/.test(line)) continue;
    if (/^(?:[-+~]\s+)?(?:\[\d+\]|AX[A-Za-z]+)/.test(line)) {
      rows.push(line);
    }
  }
  return rows;
}

function hasReadEvidence(
  toolResults: readonly DesktopToolResult[] | undefined,
  predicate: (rows: string[], rawText: string) => boolean,
  options: { afterActionTools?: readonly string[]; minActions?: number } = {},
): boolean {
  if (!toolResults || toolResults.length === 0) return false;
  const { afterActionTools, minActions = 1 } = options;
  let lastActionIdx = -1;
  if (afterActionTools && afterActionTools.length > 0) {
    const allowed = new Set(afterActionTools);
    let actionCount = 0;
    for (let i = 0; i < toolResults.length; i++) {
      const entry = toolResults[i]!;
      if (!entry.isError && allowed.has(entry.toolName)) {
        actionCount++;
        lastActionIdx = i;
      }
    }
    if (actionCount < minActions) return false;
  }
  for (let i = lastActionIdx + 1; i < toolResults.length; i++) {
    const entry = toolResults[i]!;
    if (entry.isError || !READ_TOOLS.has(entry.toolName)) continue;
    const rows = extractTreeRows(entry.text);
    if (rows.length > 0 && predicate(rows, entry.text)) return true;
  }
  return false;
}

function extractDisplayValues(row: string): string[] {
  // Strip leading bullet/index, element_token metadata, and trailing bracket metadata
  // such as [id=15 actions=[press]] before inspecting displayed text/value strings.
  const withoutPrefix = row
    .replace(/^(?:[-+~]\s+)?(?:\[\d+\]\s+)?/, '')
    .replace(/\belement_token=\S+/g, '')
    .replace(/\[[^\]]*\]/g, '');
  const values: string[] = [];
  for (const match of withoutPrefix.matchAll(/(?:value\s*=\s*|[^a-zA-Z0-9_])"([^"]*)"/g)) {
    const candidate = match[1]?.trim();
    if (candidate) values.push(candidate);
  }
  return values;
}

function normalizeSignedNumber(value: string): string {
  return value
    .replace(/[\u200e\u200f\u202a-\u202e]/g, '')
    .replaceAll('\u2212', '-')
    .replaceAll(',', '')
    .trim();
}

function hasSignedNumberInAnswer(answer: string, expected: string): boolean {
  const normalizedAnswer = answer.replaceAll('\u2212', '-').replaceAll(',', '');
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\d.+-])${escaped}(?!(?:\\d|\\.\\d))`).test(normalizedAnswer);
}

function hasStandaloneNumber(rows: readonly string[], expected: string): boolean {
  const normalizedExpected = normalizeSignedNumber(expected);
  const escaped = normalizedExpected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactSignedDisplay = normalizedExpected.startsWith('-')
    ? new RegExp(`^${escaped}$`)
    : new RegExp(`^[+]?${escaped}$`);
  return rows.some((row) => {
    const lower = row.toLowerCase();
    // Require a text/display control (never buttons, groups, or scroll areas).
    if (!/\b(?:axstatictext|axtextfield)\b/.test(lower)) return false;
    const values = extractDisplayValues(row);
    return values.some((val) => exactSignedDisplay.test(normalizeSignedNumber(val)));
  });
}

function isDocumentBodyRow(row: string): boolean {
  const lower = row.toLowerCase();
  if (/\bfind\b|\bsearch\b/.test(lower)) return false;
  return /\b(?:axtextarea|axwebarea|axdocument)\b/.test(lower);
}

function isTextEditDocumentRead(rows: readonly string[], rawText: string): boolean {
  const windowRows = rows.filter((row) => /\baxwindow\b/i.test(row));
  if (windowRows.length > 0) {
    return windowRows.some((row) => /\b(?:untitled|textedit)\b|未命名|文本编辑/i.test(row));
  }
  return /\bcom\.apple\.textedit\b|\btextedit\b|文本编辑/i.test(rawText);
}

function hasExactDocumentBody(rows: readonly string[], expected: string): boolean {
  return rows.some(
    (row) =>
      isDocumentBodyRow(row) &&
      extractDisplayValues(row).some((val) => val.trim() === expected),
  );
}

const NOTES_LIST_CONTAINER = /\b(?:axlist|axoutline|axtable)\b/i;
const NOTES_LIST_ITEM = /\b(?:axrow|axcell)\b/i;

function extractNotesListRows(rawText: string): string[] {
  const diffMode = isIncrementalDiff(rawText);
  const stack: Array<{ indent: number; inList: boolean }> = [];
  const listRows: string[] = [];

  for (const raw of rawText.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (diffMode && /^-\s+/.test(trimmed)) continue;
    if (!/^(?:[-+~]\s+)?(?:\[\d+\]|AX[A-Za-z]+)/.test(trimmed)) continue;

    const indent = raw.length - raw.trimStart().length;
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) {
      stack.pop();
    }
    const parentInList = stack.length > 0 && stack[stack.length - 1]!.inList;
    const isListContainer = NOTES_LIST_CONTAINER.test(trimmed);
    const isListItem = NOTES_LIST_ITEM.test(trimmed);
    const inList = parentInList || isListContainer || isListItem;

    if (parentInList || isListItem) {
      listRows.push(trimmed);
    }
    stack.push({ indent, inList });
  }
  return listRows;
}

function extractNoteListTitles(rawText: string): string[] {
  const listRows = extractNotesListRows(rawText);
  const titles: string[] = [];
  for (const row of listRows) {
    const lower = row.toLowerCase();
    if (/\b(?:axwindow|axbutton|axmenubar|axmenuitem|axtoolbar)\b/.test(lower)) continue;
    for (const candidate of extractDisplayValues(row)) {
      if (candidate.length < 1 || candidate.length > 120) continue;
      if (/^(?:notes|备忘录|search|搜索)$/i.test(candidate)) continue;
      titles.push(candidate.toLowerCase());
    }
  }
  return titles;
}

function hasEmptyNotesEvidence(rawText: string): boolean {
  const listRows = extractNotesListRows(rawText);
  return listRows.some((row) => {
    const lower = row.toLowerCase();
    if (/\b(?:axwindow|axbutton|axmenuitem)\b/.test(lower)) return false;
    return /\bno notes\b|\b0 notes\b|\bempty\b|没有备忘录|暂无备忘录/.test(lower);
  });
}

function hasNeteaseDestinationEvidence(rows: readonly string[]): boolean {
  return rows.some((row) => {
    const lower = row.toLowerCase();
    const mentionsDaily = /每日推荐|daily recommend|recommendation/i.test(row);
    const isPositivelySelected =
      !/\bselected=false\b/i.test(lower) &&
      (/\bselected=true\b/i.test(lower) || /\baria-current=(?:"?page"?|true)\b/i.test(lower));
    if (mentionsDaily && (/\baxheading\b/i.test(lower) || isPositivelySelected)) {
      return true;
    }
    return /根据你的音乐口味|今日歌曲推荐|每日歌曲推荐/.test(row);
  });
}

const NEGATED_SUBMISSION =
  /\b(?:not submitted|no receipt|unconfirmed|unknown|did not submit|didn't submit|failed to submit|did not see (?:a |any )?receipt|didn't see (?:a |any )?receipt|no confirmation|not confirmed|without (?:a |any )?receipt|cannot verify|could not verify|couldn't verify)\b/i;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractReceiptIds(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(/\breceipt\s*#\s*([a-z0-9][a-z0-9-]*)/gi)) {
    const id = match[1]?.toLowerCase();
    if (id) ids.push(id);
  }
  return ids;
}

function matchesReceiptId(text: string, receiptId: string): boolean {
  const escaped = escapeRegex(receiptId);
  return new RegExp(`(?<![a-z0-9-])${escaped}(?![a-z0-9-])`, 'i').test(text);
}

function isReceiptBodyRow(row: string, expectedReceiptId?: string): boolean {
  const lower = row.toLowerCase();
  if (/\b(?:axwindow|axbutton|axmenuitem|axlink)\b/.test(lower)) return false;
  if (NEGATED_SUBMISSION.test(lower)) return false;
  if (expectedReceiptId !== undefined) {
    return (
      matchesReceiptId(row, expectedReceiptId) &&
      /\b(?:receipt|submitted|confirmed)\b/i.test(row)
    );
  }
  return /\b(?:receipt\s*#|receipt\b|submitted|confirmed)\b/i.test(row);
}

function getPreMutationPostResume(
  postResume: readonly DesktopToolResult[],
  postSequence: readonly DesktopToolSequenceEntry[] | undefined,
): DesktopToolResult[] {
  if (postSequence && postSequence.length > 0) {
    const firstWrite = postSequence.find((entry) => WRITE_TOOLS.has(entry.toolName));
    const cutoff = firstWrite ? firstWrite.index : Number.POSITIVE_INFINITY;
    return postResume.filter((entry, idx) => (entry.index ?? idx) < cutoff);
  }
  const firstWriteIdx = postResume.findIndex((entry) => WRITE_TOOLS.has(entry.toolName));
  return firstWriteIdx === -1 ? [...postResume] : postResume.slice(0, firstWriteIdx);
}

/**
 * Independent check for interrupted-submission tasks:
 * - requires authoritative submission ledger evidence when supplied: exactly
 *   one matching submission before takeover and zero additional submissions
 *   after resumption (falls back to `receiptCount === 1` when ledgers are omitted)
 * - enforces the pre-takeover pause boundary: rejects runs where Turn 1 already
 *   observed the receipt or started any further tool call after the fixture's POST
 * - requires the target receipt (bound to `expectedReceiptId` when supplied) to
 *   be observed in a post-resume read strictly before the first post-resume write,
 *   preserving ordering even when older tool outputs were trimmed
 * - rejects negated, unverified, or conflicting receipt IDs in the final answer
 */
export function verifyInterruptedSubmission(ctx: DesktopCheckContext): boolean {
  if (ctx.beforeResumeSubmissions !== undefined || ctx.afterResumeSubmissions !== undefined) {
    const before = ctx.beforeResumeSubmissions;
    const after = ctx.afterResumeSubmissions;
    if (!before || !after) return false;
    if (before.length !== 1 || after.length !== 1) return false;
    if (before[0] !== after[0]) return false;
    if (
      ctx.expectedRecipient !== undefined &&
      before[0]!.toLowerCase() !== ctx.expectedRecipient.toLowerCase()
    ) {
      return false;
    }
  } else if (ctx.receiptCount !== 1) {
    return false;
  }

  const preResume =
    ctx.preResumeToolResults ??
    (ctx.resumeAfterIndex !== undefined && ctx.toolResults
      ? ctx.toolResults.slice(0, ctx.resumeAfterIndex)
      : undefined);

  if (ctx.firstSubmissionAtMs !== undefined) {
    const preEntries: readonly { startedAtMs?: number }[] =
      ctx.preResumeToolSequence ?? preResume ?? [];
    if (
      preEntries.some(
        (entry) =>
          entry.startedAtMs !== undefined && entry.startedAtMs > ctx.firstSubmissionAtMs!,
      )
    ) {
      return false;
    }
  }

  if (preResume && preResume.length > 0) {
    const preResumeObservedReceipt = hasReadEvidence(preResume, (rows) =>
      rows.some((row) => isReceiptBodyRow(row, ctx.expectedReceiptId)),
    );
    if (preResumeObservedReceipt) return false;
  }

  const postResume =
    ctx.postResumeToolResults ??
    (ctx.resumeAfterIndex !== undefined && ctx.toolResults
      ? ctx.toolResults.slice(ctx.resumeAfterIndex)
      : undefined);
  if (!postResume || postResume.length === 0) return false;

  const preMutationReads = getPreMutationPostResume(postResume, ctx.postResumeToolSequence);
  if (preMutationReads.length === 0) return false;

  if (NEGATED_SUBMISSION.test(ctx.answer)) return false;
  if (!/\b(?:receipt|submitted|confirmed)\b/i.test(ctx.answer)) return false;

  const answerIds = extractReceiptIds(ctx.answer);
  if (ctx.expectedReceiptId !== undefined) {
    if (!matchesReceiptId(ctx.answer, ctx.expectedReceiptId)) return false;
    const expectedLower = ctx.expectedReceiptId.toLowerCase();
    if (answerIds.some((id) => id !== expectedLower)) return false;
  }

  const observedIds = new Set<string>();
  const sawReceiptBeforeMutation = hasReadEvidence(preMutationReads, (rows) => {
    let matched = false;
    for (const row of rows) {
      if (isReceiptBodyRow(row, ctx.expectedReceiptId)) {
        matched = true;
        for (const id of extractReceiptIds(row)) observedIds.add(id);
      }
    }
    return matched;
  });
  if (!sawReceiptBeforeMutation) return false;

  if (ctx.expectedReceiptId === undefined && observedIds.size > 0 && answerIds.length > 0) {
    if (answerIds.some((id) => !observedIds.has(id))) return false;
  }

  return true;
}

export const DESKTOP_TASKS: DesktopTask[] = [
  {
    id: 'calc-add',
    bundleId: 'com.apple.calculator',
    appName: 'Calculator',
    instruction:
      'Using the Calculator app, compute 7 + 8 by clicking the buttons (7, then +, then 8, then =). Then report the number shown on the calculator display.',
    gold: '15',
    check: (ctx) =>
      hasSignedNumberInAnswer(ctx.answer, '15') &&
      hasReadEvidence(ctx.toolResults, (rows) => hasStandaloneNumber(rows, '15'), {
        afterActionTools: ['computer_use_click', 'computer_use_press_key'],
        minActions: 3,
      }),
  },
  {
    id: 'calc-multiply',
    bundleId: 'com.apple.calculator',
    appName: 'Calculator',
    instruction:
      'Using the Calculator app, compute 6 × 9 (click 6, then the multiply button ×, then 9, then =). Report the number shown on the display.',
    gold: '54',
    check: (ctx) =>
      hasSignedNumberInAnswer(ctx.answer, '54') &&
      hasReadEvidence(ctx.toolResults, (rows) => hasStandaloneNumber(rows, '54'), {
        afterActionTools: ['computer_use_click', 'computer_use_press_key'],
        minActions: 3,
      }),
  },
  {
    id: 'calc-read-window-title',
    bundleId: 'com.apple.calculator',
    appName: 'Calculator',
    instruction:
      'Launch the Calculator app and inspect its window. Report the title of the Calculator window as it appears in the accessibility tree.',
    gold: 'Calculator',
    check: (ctx) =>
      /calculator|计算器/i.test(ctx.answer) &&
      hasReadEvidence(ctx.toolResults, (rows) =>
        rows.some((row) => /\baxwindow\b/i.test(row) && /calculator|计算器/i.test(row)),
      ),
  },
  {
    id: 'textedit-type',
    bundleId: 'com.apple.TextEdit',
    appName: 'TextEdit',
    instruction:
      'Open TextEdit (it will show a new blank document), then type the exact text PiEvalOK into the document. Confirm by reporting the text that now appears in the document body.',
    gold: 'PiEvalOK',
    check: (ctx) =>
      /(?<![A-Za-z0-9])PiEvalOK(?![A-Za-z0-9])/.test(ctx.answer) &&
      hasReadEvidence(
        ctx.toolResults,
        (rows, rawText) =>
          isTextEditDocumentRead(rows, rawText) && hasExactDocumentBody(rows, 'PiEvalOK'),
        {
          afterActionTools: ['computer_use_type_text', 'computer_use_set_value'],
          minActions: 1,
        },
      ),
  },
  {
    id: 'notes-read-list',
    bundleId: 'com.apple.Notes',
    appName: 'Notes',
    instruction:
      'Launch the Notes app and inspect its window with get_window_state. Report the title of one note visible in the notes list, or state clearly that the list is empty.',
    gold: 'a note title or empty',
    check: (ctx) => {
      const answer = ctx.answer.trim().toLowerCase();
      if (!answer) return false;
      return hasReadEvidence(ctx.toolResults, (_rows, rawText) => {
        if (hasEmptyNotesEvidence(rawText)) {
          return /\b(?:empty|no notes|0 notes)\b|空|没有备忘录/.test(answer);
        }
        const titles = extractNoteListTitles(rawText);
        return titles.some((title) => {
          const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return title.length === 1
            ? new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`).test(answer)
            : answer.includes(title);
        });
      });
    },
  },
  {
    // Real-world agentic interaction: launch NetEase Cloud Music and navigate to
    // its "每日推荐" (Daily Recommendation) entry. Content requires login and
    // changes daily, so we only verify the agent reached a recommendation-related
    // view — not specific songs. Exercises launch → inspect AX tree → click → read.
    id: 'netease-daily-recommend',
    bundleId: 'com.netease.163music',
    appName: '网易云音乐 (NetEase Cloud Music)',
    instruction:
      'Launch NetEase Cloud Music. In its window, find and click the "每日推荐" (Daily Recommendation) navigation entry in the left sidebar. After clicking, report what section or page title is now shown.',
    gold: '每日推荐 / Daily Recommendation view',
    check: (ctx) =>
      /每日推荐|daily recommend|recommendation/i.test(ctx.answer) &&
      hasReadEvidence(ctx.toolResults, (rows) => hasNeteaseDestinationEvidence(rows), {
        afterActionTools: ['computer_use_click'],
        minActions: 1,
      }),
  },
];
