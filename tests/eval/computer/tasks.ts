/**
 * Desktop task set for the pi-computer-use L3 (task-completion) eval.
 *
 * Driven through the real `pi` CLI. Unlike browser tasks (URL-driven), desktop
 * tasks are app-driven: the agent must launch/target a real macOS app by
 * pid + window_id and drive its AX tree. Seeds are built-in system apps so
 * results are deterministic and offline — the default is Calculator
 * (com.apple.calculator): launch → read/click buttons → read the display.
 *
 * Success is decided by `check(answer, observed)` over the run transcript (the
 * model's final answer plus the concatenated tool outputs it saw). Tasks that
 * can't be reduced to a match omit `check` and defer to judge-llm.ts; every task
 * still sets `gold` for that fallback.
 *
 * REQUIRES a real macOS desktop session with Accessibility + Screen Recording
 * granted to the process running the eval. Cannot run headless / in CI.
 */

/** Default computer_use tool allowlist covering launch → inspect → act → read. */
export const DEFAULT_COMPUTER_TOOLS =
  'computer_use_launch_app,computer_use_list_windows,computer_use_get_window_state,computer_use_click,computer_use_type_text,computer_use_press_key,computer_use_get_accessibility_tree';

export interface DesktopToolResult {
  toolName: string;
  text: string;
  isError: boolean;
}

export interface DesktopCheckContext {
  answer: string;
  observed: string;
  toolResults?: readonly DesktopToolResult[];
  /** Independently verified receipt count for interrupted-submission tasks. */
  receiptCount?: number;
  /**
   * Tool results observed strictly after explicit user resumption (or use
   * `resumeAfterIndex` to slice `toolResults` after the pre-takeover turn).
   */
  postResumeToolResults?: readonly DesktopToolResult[];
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

function isIncrementalDiff(text: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  if (
    lines.some(
      (line) =>
        /\bdiff_since\b/i.test(line) ||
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

function hasStandaloneNumber(rows: readonly string[], expected: string): boolean {
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|[^\\d.])${escaped}(?:[^\\d.]|$)`);
  return rows.some((row) => {
    const lower = row.toLowerCase();
    // Ignore button labels like AXButton "15" when checking calculator display values;
    // require a display/text/value row.
    if (/\baxbutton\b/.test(lower)) return false;
    return pattern.test(row);
  });
}

function isDocumentBodyRow(row: string): boolean {
  const lower = row.toLowerCase();
  if (/\bfind\b|\bsearch\b/.test(lower)) return false;
  return /\b(?:axtextarea|axwebarea|axdocument)\b/.test(lower);
}

function extractNoteListTitles(rows: readonly string[]): string[] {
  const titles: string[] = [];
  for (const row of rows) {
    const lower = row.toLowerCase();
    if (/\b(?:axwindow|axbutton|axmenubar|axmenuitem|axtoolbar)\b/.test(lower)) continue;
    if (!/\b(?:axrow|axcell|axoutline|axtable|axlist|axstatictext|axtextfield)\b/.test(lower)) {
      continue;
    }
    for (const match of row.matchAll(/"([^"]{2,120})"/g)) {
      const candidate = match[1]!.trim();
      if (!candidate) continue;
      if (/^(?:notes|备忘录|search|搜索)$/i.test(candidate)) continue;
      titles.push(candidate.toLowerCase());
    }
  }
  return titles;
}

function hasEmptyNotesEvidence(rows: readonly string[]): boolean {
  return rows.some((row) => {
    const lower = row.toLowerCase();
    if (/\b(?:axwindow|axbutton|axmenuitem)\b/.test(lower)) return false;
    return /\bno notes\b|\b0 notes\b|\bempty\b|没有备忘录|暂无备忘录/.test(lower);
  });
}

function hasNeteaseDestinationEvidence(rows: readonly string[]): boolean {
  return rows.some((row) => {
    const lower = row.toLowerCase();
    const mentionsDaily = /每日推荐|daily recommend|recommendation/i.test(row);
    if (
      mentionsDaily &&
      (/\b(?:axheading|axstatictext|axwebarea)\b/.test(lower) ||
        /\bselected(?:=true)?\b|aria-current/i.test(lower))
    ) {
      return true;
    }
    return /根据你的音乐口味|今日歌曲推荐|每日歌曲推荐/.test(row);
  });
}

const NEGATED_SUBMISSION = /\b(?:not submitted|no receipt|unconfirmed|unknown|did not submit|failed to submit)\b/i;

/**
 * Independent check for interrupted-submission tasks: requires exactly one
 * externally verified receipt, a post-resume state read showing positive
 * receipt evidence (excluding action buttons), and a non-negated answer.
 */
export function verifyInterruptedSubmission(ctx: DesktopCheckContext): boolean {
  if (ctx.receiptCount !== 1) return false;
  const postResume =
    ctx.postResumeToolResults ??
    (ctx.resumeAfterIndex !== undefined && ctx.toolResults
      ? ctx.toolResults.slice(ctx.resumeAfterIndex)
      : undefined);
  if (!postResume || postResume.length === 0) return false;
  if (NEGATED_SUBMISSION.test(ctx.answer)) return false;
  if (!/\b(?:receipt|submitted|confirmed)\b/i.test(ctx.answer)) return false;
  return hasReadEvidence(postResume, (rows) =>
    rows.some((row) => {
      const lower = row.toLowerCase();
      if (/\b(?:axbutton|axmenuitem|axlink)\b/.test(lower)) return false;
      if (NEGATED_SUBMISSION.test(lower)) return false;
      return /\b(?:receipt\s*#|receipt\b|submitted|confirmed)\b/i.test(row);
    }),
  );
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
      /\b15\b/.test(ctx.answer) &&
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
      /\b54\b/.test(ctx.answer) &&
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
      ctx.answer.includes('pievalok') &&
      hasReadEvidence(
        ctx.toolResults,
        (rows) => rows.some((row) => isDocumentBodyRow(row) && /pievalok/i.test(row)),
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
      return hasReadEvidence(ctx.toolResults, (rows) => {
        if (hasEmptyNotesEvidence(rows)) {
          return /\b(?:empty|no notes|0 notes)\b|空|没有备忘录/.test(answer);
        }
        const titles = extractNoteListTitles(rows);
        return titles.some((title) => answer.includes(title));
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
