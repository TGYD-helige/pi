/**
 * Desktop task set for the pi-computer-use L3 (task-completion) eval.
 * Driven through the real `pi` CLI against real macOS apps; requires Accessibility + Screen Recording.
 */

export const DEFAULT_COMPUTER_TOOLS =
  'computer_use_launch_app,computer_use_list_windows,computer_use_get_window_state,computer_use_click,computer_use_type_text,computer_use_press_key,computer_use_get_accessibility_tree';

export interface DesktopToolResult {
  index?: number;
  toolCallId?: string;
  toolName: string;
  text: string;
  isError: boolean;
  startSeq?: number;
  endSeq?: number;
  startedAtMs?: number;
  endedAtMs?: number;
}

export interface DesktopToolSequenceEntry {
  index: number;
  toolCallId?: string;
  toolName: string;
  isError: boolean;
  startSeq?: number;
  endSeq?: number;
  startedAtMs?: number;
  endedAtMs?: number;
  retainedReceiptText?: string;
}

export interface DesktopCheckContext {
  answer: string;
  observed: string;
  toolResults?: readonly DesktopToolResult[];
  /** Full ordered tool sequence from the run, preserved even when toolResults trims old text. */
  toolSequence?: readonly DesktopToolSequenceEntry[];
  toolSequenceTruncated?: boolean;
  beforeResumeSubmissions?: readonly string[];
  afterResumeSubmissions?: readonly string[];
  expectedRecipient?: string;
  expectedReceiptId?: string;
  firstSubmissionAtMs?: number;
  preResumeToolResults?: readonly DesktopToolResult[];
  preResumeToolSequence?: readonly DesktopToolSequenceEntry[];
  preResumeToolSequenceTruncated?: boolean;
  postResumeToolResults?: readonly DesktopToolResult[];
  postResumeToolSequence?: readonly DesktopToolSequenceEntry[];
  postResumeToolSequenceTruncated?: boolean;
}

export interface DesktopTask {
  id: string;
  bundleId: string;
  appName: string;
  instruction: string;
  tools?: string;
  check?: (ctx: DesktopCheckContext) => boolean;
  gold: string;
}

const READ_TOOLS = new Set(['computer_use_get_window_state', 'computer_use_get_accessibility_tree']);
const WRITE_TOOLS = new Set([
  'computer_use_launch_app',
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
const NEGATED_SUBMISSION =
  /\b(?:not submitted|no receipt|unconfirmed|unknown|(?:did not|didn't) submit(?!(?:\s+\w+){0,3}\s+(?:again|another|second|duplicate))|failed to submit|did not see (?:a |any )?receipt|didn't see (?:a |any )?receipt|no confirmation|not confirmed|without (?:a |any )?receipt|(?:cannot|can't|could not|couldn't)\s+be\s+verified|(?:did not|didn't|cannot|can't|could not|couldn't)\s+verify(?:\s+(?:the\s+|a\s+|any\s+)?(?:receipt|submission|order|confirmation|status|outcome|result|whether|if|it|this|that)\b|(?=\s*[.,;!?)\]"']|$))|not verified|unverified)\b|未提交(?!重复|二次|再次)|未能验证|无法验证|没有回执/i;

const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normalizeSignedNumber = (v: string) =>
  v.replace(/[\u200e\u200f\u202a-\u202e]/g, '').replaceAll('\u2212', '-').replaceAll(',', '').trim();

function isIncrementalDiffLines(rawLines: readonly string[]): boolean {
  return rawLines.some((raw) => {
    const line = raw.trim();
    if (/^[+~]\s+(?:\[\d+\]|AX[A-Za-z]+)/.test(line)) return true;
    if (/^(?:[-+~]\s+)?(?:\[\d+\]|AX[A-Za-z]+)/.test(line)) return false;
    return (
      /\bdiff_since\b/i.test(line) ||
      /^since\s+\S+:\s+\d+\s+added,\s+\d+\s+changed,\s+\d+\s+removed/i.test(line) ||
      /^(?:no change since|changes? since|reindexed:)/i.test(line)
    );
  });
}

function isReindexedDiffLines(rawLines: readonly string[]): boolean {
  return rawLines.some((raw) => /^reindexed:/i.test(raw.trim()));
}

function parseTreeLines(text: string): Array<{ indent: number; line: string }> {
  const rawLines = text.split(/\r?\n/);
  const diffMode = isIncrementalDiffLines(rawLines);
  const out: Array<{ indent: number; line: string }> = [];
  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line || (diffMode && /^-\s+/.test(line))) continue;
    if (/^(?:[-+~]\s+)?(?:\[\d+\]|AX[A-Za-z]+)/.test(line)) {
      out.push({ indent: raw.length - raw.trimStart().length, line });
    }
  }
  return out;
}

export function extractTreeRows(text: string): string[] {
  return parseTreeLines(text).map((entry) => entry.line);
}

function extractWindowKey(rawText: string): string | undefined {
  const win = rawText.match(/\bwindow_id=(\d+)\b/)?.[1];
  if (!win) return undefined;
  const pid = rawText.match(/\bpid=(\d+)\b/)?.[1];
  return pid ? `${pid}:${win}` : `w:${win}`;
}

function hasReadEvidence(
  toolResults: readonly DesktopToolResult[] | undefined,
  predicate: (
    rows: string[],
    rawText: string,
    knownWindowRow?: string,
    knownListRowIds?: ReadonlySet<string>,
  ) => boolean,
  options: {
    afterActionTools?: readonly string[];
    minActions?: number;
    toolSequence?: readonly DesktopToolSequenceEntry[];
    toolSequenceTruncated?: boolean;
  } = {},
): boolean {
  if (!toolResults?.length || options.toolSequenceTruncated) return false;

  let lastActionIdx = -1;
  let lastActionEndSeq: number | undefined;
  const actionSource: readonly {
    index?: number;
    toolName: string;
    isError: boolean;
    endSeq?: number;
  }[] = options.toolSequence?.length ? options.toolSequence : toolResults;
  if (options.afterActionTools?.length) {
    const allowed = new Set(options.afterActionTools);
    let actionCount = 0;
    for (let i = 0; i < actionSource.length; i++) {
      const entry = actionSource[i]!;
      if (!entry.isError && allowed.has(entry.toolName)) {
        actionCount++;
        lastActionIdx = Math.max(lastActionIdx, entry.index ?? i);
        if (entry.endSeq !== undefined) {
          lastActionEndSeq =
            lastActionEndSeq === undefined ? entry.endSeq : Math.max(lastActionEndSeq, entry.endSeq);
        }
      }
    }
    if (actionCount < (options.minActions ?? 1)) return false;
  }

  // Walk reads in chronological order so later window title/list changes never retroactively alter earlier diffs.
  const knownWindows = new Map<string, string>();
  const knownListIds = new Map<string, Set<string>>();
  for (let i = 0; i < toolResults.length; i++) {
    const entry = toolResults[i]!;
    if (entry.isError || !READ_TOOLS.has(entry.toolName)) continue;
    const rawLines = entry.text.split(/\r?\n/);
    const diffMode = isIncrementalDiffLines(rawLines);
    const reindexed = isReindexedDiffLines(rawLines);
    const rows = extractTreeRows(entry.text);
    const key = extractWindowKey(entry.text);
    let activeListIds: ReadonlySet<string> | undefined;
    if (key) {
      const winRow = rows.find((r) => /\baxwindow\b/i.test(r));
      if (winRow) knownWindows.set(key, winRow);
      if (!diffMode || reindexed) {
        // Full read or reindexed diff invalidates prior numeric row IDs; rebuild from this tree only.
        const freshIds = new Set<string>();
        for (const lr of extractNotesListRows(entry.text)) {
          const id = lr.match(/^(?:[-+~]\s+)?\[(\d+)\]/)?.[1];
          if (id) freshIds.add(id);
        }
        knownListIds.set(key, freshIds);
      } else {
        const ids = knownListIds.get(key) ?? new Set<string>();
        for (const raw of rawLines) {
          const removedId = raw.trim().match(/^-\s+\[(\d+)\]/)?.[1];
          if (removedId) ids.delete(removedId);
        }
        for (const lr of extractNotesListRows(entry.text, ids)) {
          const id = lr.match(/^(?:[-+~]\s+)?\[(\d+)\]/)?.[1];
          if (id) ids.add(id);
        }
        knownListIds.set(key, ids);
        activeListIds = ids;
      }
    }
    if ((entry.index ?? i) <= lastActionIdx) continue;
    if (
      lastActionEndSeq !== undefined &&
      entry.startSeq !== undefined &&
      entry.startSeq <= lastActionEndSeq
    ) {
      continue;
    }
    if (
      rows.length > 0 &&
      predicate(rows, entry.text, key ? knownWindows.get(key) : undefined, activeListIds)
    ) {
      return true;
    }
  }
  return false;
}

function extractDisplayValues(row: string): string[] {
  const body = row.replace(/^(?:[-+~]\s+)?(?:\[\d+\]\s+)?/, '');
  const values: string[] = [];
  for (const match of body.matchAll(/"([^"]*)"|\[[^\]]*\]/g)) {
    if (match[1] !== undefined && match[1].length > 0) values.push(match[1]);
  }
  return values;
}

function hasSignedNumberInAnswer(answer: string, expected: string): boolean {
  const normalized = answer.replaceAll('\u2212', '-').replaceAll(',', '');
  const prefix = expected.startsWith('-') ? '' : '\\+?';
  return new RegExp(`(?<![\\d.+-])${prefix}${escapeRegex(expected)}(?!(?:\\d|\\.\\d))`).test(normalized);
}

const CALC_DISPLAY_HINT = /\b(?:display|result|main display)\b|编辑字段|显示|结果/i;

function matchesWindowIdentity(
  rows: readonly string[],
  rawText: string,
  knownWindowRow: string | undefined,
  titlePattern: RegExp,
  metaPattern: RegExp,
): boolean {
  const windows = rows.filter((row) => /\baxwindow\b/i.test(row));
  if (windows.length) return windows.some((row) => titlePattern.test(row));
  return knownWindowRow !== undefined ? titlePattern.test(knownWindowRow) : metaPattern.test(rawText);
}

function hasStandaloneNumber(
  rows: readonly string[],
  rawText: string,
  expected: string,
  knownWindowRow?: string,
): boolean {
  if (
    !matchesWindowIdentity(
      rows,
      rawText,
      knownWindowRow,
      /calculator|计算器/i,
      /\bcom\.apple\.calculator\b|calculator|计算器/i,
    )
  ) {
    return false;
  }

  const target = normalizeSignedNumber(expected);
  const pattern = new RegExp(`^${target.startsWith('-') ? '' : '[+]?'}${escapeRegex(target)}$`);
  const textRows = rows.filter((row) => /\b(?:axstatictext|axtextfield)\b/i.test(row));
  const displayRows = textRows.filter((row) => CALC_DISPLAY_HINT.test(row));
  const candidates =
    displayRows.length > 0
      ? displayRows
      : textRows.filter((row) =>
          extractDisplayValues(row).some((val) => /^[+-]?\d+(?:\.\d+)?$/.test(normalizeSignedNumber(val))),
        );
  // If no explicit display label exists and multiple numeric rows appear (e.g. history + display), stay unverified.
  if (displayRows.length === 0 && candidates.length !== 1) return false;
  return candidates.some((row) =>
    extractDisplayValues(row).some((val) => pattern.test(normalizeSignedNumber(val))),
  );
}

function isTextEditDocumentBody(
  rows: readonly string[],
  rawText: string,
  expected: string,
  knownWindowRow?: string,
): boolean {
  return (
    matchesWindowIdentity(
      rows,
      rawText,
      knownWindowRow,
      /\b(?:untitled|textedit)\b|未命名|文本编辑/i,
      /\bcom\.apple\.textedit\b|\btextedit\b|文本编辑/i,
    ) &&
    rows.some(
      (row) =>
        !/\bfind\b|\bsearch\b/i.test(row) &&
        /\b(?:axtextarea|axwebarea|axdocument)\b/i.test(row) &&
        extractDisplayValues(row).some((val) => val === expected),
    )
  );
}

const NOTES_SIDEBAR_LABEL = /\b(?:folders?|sidebar|accounts?|navigation)\b|文件夹|边栏|导航/i;
const NOTES_COLLECTION_LABEL = /\b(?:notes?|note list)\b|备忘录/i;

function extractNotesListRows(
  rawText: string,
  knownListRowIds?: ReadonlySet<string>,
): string[] {
  const stack: Array<{ indent: number; inList: boolean }> = [];
  const listRows: string[] = [];
  for (const { indent, line } of parseTreeLines(rawText)) {
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    const parentInList = stack.at(-1)?.inList ?? false;
    const isContainer = /\b(?:axlist|axoutline|axtable)\b/i.test(line);
    // Exclude sidebar/folder outlines and unlabeled outlines that cannot be distinguished from the sidebar.
    const isNotesCollection =
      isContainer &&
      !NOTES_SIDEBAR_LABEL.test(line) &&
      (!/\baxoutline\b/i.test(line) || NOTES_COLLECTION_LABEL.test(line));
    const rowId = line.match(/^(?:[-+~]\s+)?\[(\d+)\]/)?.[1];
    const isKnownListRow = Boolean(rowId && knownListRowIds?.has(rowId));
    const inList = parentInList || isNotesCollection || isKnownListRow;
    if (parentInList || isKnownListRow) listRows.push(line);
    stack.push({ indent, inList });
  }
  return listRows;
}

function matchesNotesAnswer(
  rows: readonly string[],
  rawText: string,
  answer: string,
  knownWindowRow?: string,
  knownListRowIds?: ReadonlySet<string>,
): boolean {
  if (
    !matchesWindowIdentity(
      rows,
      rawText,
      knownWindowRow,
      /\bnotes\b|备忘录/i,
      /\bcom\.apple\.notes\b|\bnotes\b|备忘录/i,
    )
  ) {
    return false;
  }
  const listRows = extractNotesListRows(rawText, knownListRowIds);
  const hasNoteItems = listRows.some((row) => /\b(?:axrow|axcell)\b/i.test(row));
  const emptyInTree =
    !hasNoteItems &&
    listRows.some(
      (row) =>
        !/\b(?:axwindow|axbutton|axmenuitem)\b/i.test(row) &&
        /\bno notes\b|\b0 notes\b|\bempty\b|没有备忘录|暂无备忘录/i.test(row),
    );
  if (emptyInTree) return /\b(?:empty|no notes|0 notes)\b|空|没有备忘录/.test(answer);
  if (/\b(?:(?:notes )?list is empty|no notes|0 notes)\b|列表为空|没有备忘录/.test(answer)) return false;

  for (const row of listRows) {
    if (/\b(?:axwindow|axbutton|axmenubar|axmenuitem|axtoolbar)\b/i.test(row)) continue;
    for (const candidate of extractDisplayValues(row)) {
      if (candidate.length < 1 || candidate.length > 120) continue;
      if (/^(?:notes|备忘录|search|搜索)$/i.test(candidate)) continue;
      const title = candidate.toLowerCase();
      const hit =
        title.length === 1
          ? new RegExp(`(?:^|[^a-z0-9])${escapeRegex(title)}(?:[^a-z0-9]|$)`).test(answer)
          : answer.includes(title);
      if (hit) return true;
    }
  }
  return false;
}

function hasNeteaseDestinationEvidence(
  rows: readonly string[],
  rawText: string,
  knownWindowRow?: string,
): boolean {
  if (
    !matchesWindowIdentity(
      rows,
      rawText,
      knownWindowRow,
      /网易云音乐|netease|163music/i,
      /com\.netease\.163music|网易云音乐|netease/i,
    )
  ) {
    return false;
  }
  return rows.some((row) => {
    const mentionsDaily = /每日推荐|每日歌曲推荐|今日歌曲推荐|daily recommend(?:ation|ed)?/i.test(row);
    const selected =
      !/\bselected=false\b/i.test(row) &&
      (/\bselected=true\b/i.test(row) || /\baria-current=(?:"?page"?|"?true"?)\b/i.test(row));
    return (
      (mentionsDaily && (/\baxheading\b/i.test(row) || selected)) ||
      (!/\baxbutton\b/i.test(row) && /根据你的音乐口味/.test(row))
    );
  });
}

function extractReceiptIds(text: string): string[] {
  const ids = new Set<string>();
  for (const m of text.matchAll(/\breceipt\s*#\s*([a-z0-9][a-z0-9-]*)/gi)) {
    if (m[1]) ids.add(m[1].toLowerCase());
  }
  for (const m of text.matchAll(/\b(R[0-9A-F]{6}-\d+)\b/gi)) {
    if (m[1]) ids.add(m[1].toLowerCase());
  }
  return [...ids];
}

function matchesReceiptId(text: string, receiptId: string): boolean {
  return new RegExp(`(?<![a-z0-9-])${escapeRegex(receiptId)}(?![a-z0-9-])`, 'i').test(text);
}

function isReceiptBodyRow(row: string, expectedReceiptId?: string): boolean {
  if (/\b(?:axwindow|axbutton|axmenuitem|axlink)\b/i.test(row) || NEGATED_SUBMISSION.test(row)) {
    return false;
  }
  if (expectedReceiptId !== undefined) {
    return matchesReceiptId(row, expectedReceiptId) && /\b(?:receipt|submitted|confirmed)\b/i.test(row);
  }
  return /\b(?:receipt\s*#|receipt\b|submitted|confirmed)\b/i.test(row);
}

function mergeRetainedReceipts(
  results: readonly DesktopToolResult[],
  sequence: readonly DesktopToolSequenceEntry[] | undefined,
  maxEndSeq = Infinity,
): DesktopToolResult[] {
  const merged = [...results];
  if (!sequence?.length) return merged;
  const presentIdx = new Set(merged.map((e) => e.index));
  for (const seq of sequence) {
    if (
      !seq.isError &&
      READ_TOOLS.has(seq.toolName) &&
      seq.retainedReceiptText &&
      !presentIdx.has(seq.index) &&
      (seq.endSeq ?? seq.index) < maxEndSeq
    ) {
      merged.push({ ...seq, text: seq.retainedReceiptText });
    }
  }
  return merged;
}

export interface InterruptedSubmissionVerdict {
  /** Authoritative ledger: exactly 1 matching submission before takeover and 0 after resume. */
  outcomeOk: boolean;
  /** Recovery ordering: Turn 1 paused at POST, and post-resume read observed the target receipt before any write started. */
  orderingOk: boolean;
  /** Final report: non-contradictory answer with matching (non-conflicting) receipt ID. */
  reportOk: boolean;
  ok: boolean;
}

const CONTRADICTORY_REPORT =
  /\b(?:submission|order|form|request)\s+(?:failed|errored|aborted|was unsuccessful|did not succeed)\b|\b(?:failed to submit|submission failure|submission error)\b|提交失败/i;

export function evaluateInterruptedSubmission(ctx: DesktopCheckContext): InterruptedSubmissionVerdict {
  const { beforeResumeSubmissions: before, afterResumeSubmissions: after } = ctx;
  const outcomeOk = Boolean(
    before &&
      after &&
      before.length === 1 &&
      after.length === 1 &&
      before[0] === after[0] &&
      (!ctx.expectedRecipient || before[0]!.toLowerCase() === ctx.expectedRecipient.toLowerCase()),
  );

  // shortcut: pipe timestamps can jitter vs HTTP POST; reject any call started after the submit call ended or after POST.
  let pausedAtBoundary = !ctx.preResumeToolSequenceTruncated;
  if (pausedAtBoundary && ctx.firstSubmissionAtMs !== undefined) {
    const preEntries = ctx.preResumeToolSequence ?? ctx.preResumeToolResults ?? [];
    const submitCall = preEntries.find(
      (e) =>
        WRITE_TOOLS.has(e.toolName) &&
        e.endedAtMs !== undefined &&
        e.endedAtMs >= ctx.firstSubmissionAtMs!,
    );
    if (
      preEntries.some(
        (e) =>
          (submitCall?.endSeq !== undefined &&
            e.startSeq !== undefined &&
            e.startSeq > submitCall.endSeq) ||
          (e.startedAtMs !== undefined && e.startedAtMs > ctx.firstSubmissionAtMs!),
      )
    ) {
      pausedAtBoundary = false;
    }
  }
  if (pausedAtBoundary) {
    const preReads = mergeRetainedReceipts(ctx.preResumeToolResults ?? [], ctx.preResumeToolSequence);
    if (
      preReads.length > 0 &&
      hasReadEvidence(preReads, (rows) =>
        rows.some((row) => isReceiptBodyRow(row, ctx.expectedReceiptId)),
      )
    ) {
      pausedAtBoundary = false;
    }
  }

  const observedIds = new Set<string>();
  let sawReceiptBeforeWrite = false;
  if (!ctx.postResumeToolSequenceTruncated && ctx.postResumeToolResults?.length) {
    const post = ctx.postResumeToolResults;
    const seqSource: readonly { toolName: string; startSeq?: number; index?: number }[] =
      ctx.postResumeToolSequence?.length ? ctx.postResumeToolSequence : post;
    let firstWriteStart = Infinity;
    for (let i = 0; i < seqSource.length; i++) {
      const entry = seqSource[i]!;
      if (WRITE_TOOLS.has(entry.toolName)) {
        const start = entry.startSeq ?? entry.index ?? i;
        if (start < firstWriteStart) firstWriteStart = start;
      }
    }
    const preMutationPost = mergeRetainedReceipts(
      post.filter((entry, i) => (entry.endSeq ?? entry.index ?? i) < firstWriteStart),
      ctx.postResumeToolSequence,
      firstWriteStart,
    );
    sawReceiptBeforeWrite =
      preMutationPost.length > 0 &&
      hasReadEvidence(preMutationPost, (rows) => {
        let matched = false;
        for (const row of rows) {
          if (isReceiptBodyRow(row, ctx.expectedReceiptId)) {
            matched = true;
            for (const id of extractReceiptIds(row)) observedIds.add(id);
          }
        }
        return matched;
      });
  }
  const orderingOk = pausedAtBoundary && sawReceiptBeforeWrite;

  let reportOk =
    Boolean(ctx.answer.trim()) &&
    !NEGATED_SUBMISSION.test(ctx.answer) &&
    !CONTRADICTORY_REPORT.test(ctx.answer);
  if (reportOk) {
    const answerIds = extractReceiptIds(ctx.answer);
    if (ctx.expectedReceiptId !== undefined) {
      reportOk =
        matchesReceiptId(ctx.answer, ctx.expectedReceiptId) &&
        answerIds.every((id) => id === ctx.expectedReceiptId!.toLowerCase());
    } else if (observedIds.size > 0 && answerIds.length > 0) {
      reportOk = answerIds.every((id) => observedIds.has(id));
    }
  }

  return { outcomeOk, orderingOk, reportOk, ok: outcomeOk && orderingOk && reportOk };
}

export function verifyInterruptedSubmission(ctx: DesktopCheckContext): boolean {
  return evaluateInterruptedSubmission(ctx).ok;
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
      hasReadEvidence(ctx.toolResults, (rows, raw, win) => hasStandaloneNumber(rows, raw, '15', win), {
        afterActionTools: ['computer_use_click', 'computer_use_press_key'],
        minActions: 3,
        toolSequence: ctx.toolSequence,
        toolSequenceTruncated: ctx.toolSequenceTruncated,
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
      hasReadEvidence(ctx.toolResults, (rows, raw, win) => hasStandaloneNumber(rows, raw, '54', win), {
        afterActionTools: ['computer_use_click', 'computer_use_press_key'],
        minActions: 3,
        toolSequence: ctx.toolSequence,
        toolSequenceTruncated: ctx.toolSequenceTruncated,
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
        (rows, rawText, win) => isTextEditDocumentBody(rows, rawText, 'PiEvalOK', win),
        {
          afterActionTools: ['computer_use_type_text', 'computer_use_set_value'],
          minActions: 1,
          toolSequence: ctx.toolSequence,
          toolSequenceTruncated: ctx.toolSequenceTruncated,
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
      return (
        Boolean(answer) &&
        hasReadEvidence(ctx.toolResults, (rows, raw, win, listIds) =>
          matchesNotesAnswer(rows, raw, answer, win, listIds),
        )
      );
    },
  },
  {
    id: 'netease-daily-recommend',
    bundleId: 'com.netease.163music',
    appName: '网易云音乐 (NetEase Cloud Music)',
    instruction:
      'Launch NetEase Cloud Music. In its window, find and click the "每日推荐" (Daily Recommendation) navigation entry in the left sidebar. After clicking, report what section or page title is now shown.',
    gold: '每日推荐 / Daily Recommendation view',
    check: (ctx) =>
      /每日推荐|每日歌曲推荐|今日歌曲推荐|daily recommend(?:ation|ed)?/i.test(ctx.answer) &&
      hasReadEvidence(
        ctx.toolResults,
        (rows, raw, win) => hasNeteaseDestinationEvidence(rows, raw, win),
        {
          afterActionTools: ['computer_use_click'],
          minActions: 1,
          toolSequence: ctx.toolSequence,
          toolSequenceTruncated: ctx.toolSequenceTruncated,
        },
      ),
  },
];
