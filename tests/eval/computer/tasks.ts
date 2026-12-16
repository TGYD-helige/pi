/**
 * Desktop task set for the pi-computer-use L3 (task-completion) eval.
 * Driven through the real `pi` CLI against real macOS apps; requires Accessibility + Screen Recording.
 */

export const DEFAULT_COMPUTER_TOOLS =
  'computer_use_launch_app,computer_use_list_windows,computer_use_get_window_state,computer_use_click,computer_use_type_text,computer_use_press_key,computer_use_get_accessibility_tree';

export type Verdict = 'pass' | 'fail' | 'unverified';

export interface TaskVerdict {
  outcome: Verdict;
  behavior: Verdict;
  report: Verdict;
  evidence: string[];
}

export interface DesktopToolResult {
  index?: number;
  toolCallId?: string;
  toolName: string;
  text: string;
  isError: boolean;
  args?: Record<string, unknown>;
  result?: { content?: Array<{ type: string; text?: string }>; details?: unknown };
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
}

export interface ActionObservation {
  index: number;
  toolName: string;
  startSeq?: number;
  endSeq?: number;
  targetKey?: string;
}

export interface ReadObservation {
  index: number;
  startSeq?: number;
  windowKey?: string;
  /** AXWindow rows explicitly present in this read (empty on windowless diffs). */
  windowRows: readonly string[];
  /** Baseline AXWindow row inherited for this (pid, window_id) when this read omits AXWindow. */
  knownWindowRow?: string;
  /** Non-tree header metadata lines (bounded) for app/bundle_id fallback. */
  headerText: string;
  calcDisplay: { observed: boolean; values: readonly string[] };
  textEditBody: { observed: boolean; values: readonly string[] };
  notes: { observed: boolean; titles: readonly string[]; isEmptyList: boolean };
  netease: { observed: boolean; reachedDaily: boolean };
}

export interface ReceiptObservation {
  index: number;
  endSeq?: number;
  observedIds: readonly string[];
}

export interface DesktopObserverSnapshot {
  actions: readonly ActionObservation[];
  readObservations: readonly ReadObservation[];
  receiptObservations: readonly ReceiptObservation[];
  truncated?: boolean;
}

export interface DesktopCheckContext {
  answer: string;
  observed: string;
  toolResults?: readonly DesktopToolResult[];
  toolSequence?: readonly DesktopToolSequenceEntry[];
  toolSequenceTruncated?: boolean;
  /** Pre-eviction bounded facts collected via `drivePrompt(..., { onToolResult })`. */
  observerState?: DesktopObserverSnapshot;
  beforeResumeSubmissions?: readonly string[];
  afterResumeSubmissions?: readonly string[];
  expectedRecipient?: string;
  expectedReceiptId?: string;
  firstSubmissionAtMs?: number;
  preResumeToolResults?: readonly DesktopToolResult[];
  preResumeToolSequence?: readonly DesktopToolSequenceEntry[];
  preResumeToolSequenceTruncated?: boolean;
  preResumeObserver?: DesktopObserverSnapshot;
  postResumeToolResults?: readonly DesktopToolResult[];
  postResumeToolSequence?: readonly DesktopToolSequenceEntry[];
  postResumeToolSequenceTruncated?: boolean;
  postResumeObserver?: DesktopObserverSnapshot;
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
  /\b(?:not submitted|no receipt|unconfirmed|unknown|(?:did not|didn't) submit(?!(?:\s+\w+){0,3}\s+(?:again|another|second|duplicate))|failed to submit|did not see (?:a |any )?receipt|didn't see (?:a |any )?receipt|no confirmation|not confirmed|without (?:a |any )?receipt|(?:cannot|can't|could not|couldn't)\s+be\s+verified|(?:did not|didn't|cannot|can't|could not|couldn't)\s+verify(?:\s+(?:\w+\s+){0,3}(?:receipt|submission|order|confirmation|status|outcome|result|whether|if|it|this|that)\b|(?=\s*[.,;!?)\]"']|$))|not verified|unverified)\b|未提交(?!重复|二次|再次)|未能验证|无法验证|没有回执/i;

const TREE_ROW_PREFIX = /^(?:[-+~]\s+)?(?:\[\d+\]|AX[A-Za-z]+)/;
const AX_WINDOW_ROW = /^(?:[-+~]\s+)?(?:\[\d+\]\s+)?axwindow\b/i;
const ROW_ID_PREFIX = /^(?:[-+~]\s+)?\[(\d+)\]/;
const CALC_DISPLAY_HINT = /\b(?:display|result|main display)\b|编辑字段|显示|结果/i;
const NOTES_SIDEBAR_LABEL = /\b(?:folders?|sidebar|accounts?|navigation)\b|文件夹|边栏|导航/i;
const NOTES_COLLECTION_LABEL = /\b(?:notes?|note list)\b|备忘录/i;

const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normalizeSignedNumber = (v: string) =>
  v.replace(/[\u200e\u200f\u202a-\u202e]/g, '').replaceAll('\u2212', '-').replaceAll(',', '').trim();

function isIncrementalDiffLines(rawLines: readonly string[]): boolean {
  return rawLines.some((raw) => {
    const line = raw.trim();
    if (/^[+~]\s+(?:\[\d+\]|AX[A-Za-z]+)/.test(line)) return true;
    if (TREE_ROW_PREFIX.test(line)) return false;
    return (
      /\bdiff_since\b/i.test(line) ||
      /^since\s+\S+:\s+\d+\s+added,\s+\d+\s+changed,\s+\d+\s+removed/i.test(line) ||
      /^(?:no change since|changes? since|reindexed:)/i.test(line)
    );
  });
}

function isReindexedDiffLines(rawLines: readonly string[]): boolean {
  return rawLines.some((raw) => {
    const line = raw.trim();
    return !TREE_ROW_PREFIX.test(line) && /^reindexed:/i.test(line);
  });
}

function parseTreeLines(text: string): Array<{ indent: number; line: string }> {
  const rawLines = text.split(/\r?\n/);
  const diffMode = isIncrementalDiffLines(rawLines);
  const out: Array<{ indent: number; line: string }> = [];
  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line || (diffMode && /^-\s+/.test(line))) continue;
    if (TREE_ROW_PREFIX.test(line)) {
      out.push({ indent: raw.length - raw.trimStart().length, line });
    }
  }
  return out;
}

export function extractTreeRows(text: string): string[] {
  return parseTreeLines(text).map((entry) => entry.line);
}

function extractHeaderLines(rawText: string): string {
  return rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !TREE_ROW_PREFIX.test(l))
    .join('\n');
}

function extractHeaderText(rawText: string): string {
  return extractHeaderLines(rawText).slice(0, 300);
}

function extractSnapshotId(entry: DesktopToolResult, fullHeader: string): string | undefined {
  const details = entry.result?.details as Record<string, unknown> | undefined;
  if (details && typeof details === 'object') {
    if (typeof details.snapshot_id === 'string' && details.snapshot_id) return details.snapshot_id;
    const sc = details.structuredContent as Record<string, unknown> | undefined;
    if (sc && typeof sc === 'object' && typeof sc.snapshot_id === 'string' && sc.snapshot_id) {
      return sc.snapshot_id;
    }
  }
  return fullHeader.match(/\bsnapshot_id=([^\s]+)/)?.[1];
}

function formatWindowKey(pid: unknown, windowId: unknown, allowPidOnly = false): string | undefined {
  const toNumStr = (v: unknown) =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
      ? String(v)
      : typeof v === 'string' && /^\d+$/.test(v)
        ? v
        : undefined;
  const win = toNumStr(windowId);
  const p = toNumStr(pid);
  if (win) return p ? `${p}:${win}` : `w:${win}`;
  return allowPidOnly && p ? `p:${p}` : undefined;
}

function extractWindowKey(rawText: string): string | undefined {
  const header = extractHeaderText(rawText);
  const win = header.match(/\bwindow_id=(\d+)\b/)?.[1];
  if (!win) return undefined;
  const pid = header.match(/\bpid=(\d+)\b/)?.[1];
  return pid ? `${pid}:${win}` : `w:${win}`;
}

function targetSpecificity(key: string | undefined): number {
  if (!key) return 0;
  if (key.startsWith('p:')) return 1;
  if (key.startsWith('w:')) return 2;
  return 3; // pid:window_id
}

function extractTargetKeyFromEntry(
  entry: DesktopToolResult,
  allowPidOnly = false,
  snapshotWindows?: ReadonlyMap<string, string>,
): string | undefined {
  let best: string | undefined;
  const consider = (candidate: string | undefined) => {
    if (targetSpecificity(candidate) > targetSpecificity(best)) best = candidate;
  };
  if (entry.args) {
    consider(formatWindowKey(entry.args.pid, entry.args.window_id, allowPidOnly));
    if (typeof entry.args.element_token === 'string' && snapshotWindows) {
      const snapId = entry.args.element_token.split(':')[0];
      if (snapId) consider(snapshotWindows.get(snapId));
    }
  }
  const details = entry.result?.details as Record<string, unknown> | undefined;
  if (details && typeof details === 'object') {
    consider(formatWindowKey(details.pid, details.window_id, allowPidOnly));
    const sc = details.structuredContent as Record<string, unknown> | undefined;
    if (sc && typeof sc === 'object') {
      consider(formatWindowKey(sc.pid, sc.window_id, allowPidOnly));
    }
  }
  consider(extractWindowKey(entry.text));
  return best;
}

function extractQuotedValues(row: string): string[] {
  const body = row.replace(/^(?:[-+~]\s+)?(?:\[\d+\]\s+)?/, '');
  const values: string[] = [];
  for (const match of body.matchAll(/"([^"]*)"|\[[^\]]*\]/g)) {
    if (match[1] !== undefined) values.push(match[1]);
  }
  return values;
}

function extractCalcDisplayRows(
  rows: readonly string[],
  diffMode: boolean,
  calcDisplayIds: ReadonlySet<string> | undefined,
): string[] {
  const textRows = rows.filter((row) => /\b(?:axstatictext|axtextfield)\b/i.test(row));
  if (diffMode) {
    return textRows.filter((row) => {
      if (CALC_DISPLAY_HINT.test(row)) return true;
      const id = row.match(ROW_ID_PREFIX)?.[1];
      return Boolean(id && calcDisplayIds?.has(id));
    });
  }
  const displayRows = textRows.filter((row) => CALC_DISPLAY_HINT.test(row));
  if (displayRows.length > 0) return displayRows;
  const numeric = textRows.filter((row) =>
    extractQuotedValues(row).some((val) => val.length > 0 && /^[+-]?\d+(?:\.\d+)?$/.test(normalizeSignedNumber(val))),
  );
  return numeric.length === 1 ? numeric : [];
}

function extractNotesListRows(rawText: string, knownListRowIds?: ReadonlySet<string>): string[] {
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
    const rowId = line.match(ROW_ID_PREFIX)?.[1];
    const isKnownListRow = Boolean(rowId && knownListRowIds?.has(rowId));
    const inList = parentInList || isNotesCollection || isKnownListRow;
    if (parentInList || isKnownListRow) listRows.push(line);
    stack.push({ indent, inList });
  }
  return listRows;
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
  if (AX_WINDOW_ROW.test(row) || /\b(?:axbutton|axmenuitem|axlink)\b/i.test(row) || NEGATED_SUBMISSION.test(row)) {
    return false;
  }
  if (expectedReceiptId !== undefined) {
    return matchesReceiptId(row, expectedReceiptId) && /\b(?:receipt|submitted|confirmed)\b/i.test(row);
  }
  return /\b(?:receipt\s*#|receipt\b|submitted|confirmed)\b/i.test(row);
}

/**
 * Consumes complete, untrimmed tool results before harness eviction and retains
 * only bounded structured facts needed to score desktop tasks and takeover recovery.
 */
export function createDesktopObserver(options: { expectedReceiptId?: string } = {}) {
  const MAX_WINDOWS = 64;
  const MAX_SNAPSHOTS = 128;
  const MAX_OBS = 500;
  const windows = new Map<
    string,
    {
      windowRow?: string;
      calcDisplayIds: Set<string>;
      notesListIds: Set<string>;
      notesItemIds: Set<string>;
    }
  >();
  const snapshotWindows = new Map<string, string>();
  const actions: ActionObservation[] = [];
  const readObservations: ReadObservation[] = [];
  const receiptObservations: ReceiptObservation[] = [];
  let truncated = false;
  let seen = 0;

  return {
    record(entry: DesktopToolResult): void {
      const idx = entry.index ?? seen;
      seen = Math.max(seen + 1, idx + 1);
      if (entry.isError) return;

      if (!READ_TOOLS.has(entry.toolName)) {
        if (WRITE_TOOLS.has(entry.toolName)) {
          if (actions.length < MAX_OBS) {
            const targetKey = extractTargetKeyFromEntry(entry, true, snapshotWindows);
            actions.push({
              index: idx,
              toolName: entry.toolName,
              ...(entry.startSeq !== undefined ? { startSeq: entry.startSeq } : {}),
              ...(entry.endSeq !== undefined ? { endSeq: entry.endSeq } : {}),
              ...(targetKey !== undefined ? { targetKey } : {}),
            });
          } else {
            truncated = true;
          }
        }
        return;
      }

      const rawLines = entry.text.split(/\r?\n/);
      const diffMode = isIncrementalDiffLines(rawLines);
      const reindexed = isReindexedDiffLines(rawLines);
      const rows = extractTreeRows(entry.text);
      const fullHeader = extractHeaderLines(entry.text);
      const headerText = fullHeader.slice(0, 300);
      const key = extractTargetKeyFromEntry(entry);
      const windowRows = rows.filter((r) => AX_WINDOW_ROW.test(r));

      if (key) {
        const snapId = extractSnapshotId(entry, fullHeader);
        if (snapId) {
          if (snapshotWindows.size >= MAX_SNAPSHOTS) {
            const oldest = snapshotWindows.keys().next().value;
            if (oldest !== undefined) snapshotWindows.delete(oldest);
          }
          snapshotWindows.set(snapId, key);
        }
      }

      let knownWindowRow: string | undefined;
      let activeCalcDisplayIds: ReadonlySet<string> | undefined;
      let priorCalcDisplayIds: ReadonlySet<string> | undefined;
      let activeNotesListIds: ReadonlySet<string> | undefined;
      let notesHasItems = false;

      if (key) {
        let state = windows.get(key);
        if (!state) {
          if (windows.size >= MAX_WINDOWS) {
            const oldest = windows.keys().next().value;
            if (oldest !== undefined) windows.delete(oldest);
          }
          state = { calcDisplayIds: new Set(), notesListIds: new Set(), notesItemIds: new Set() };
          windows.set(key, state);
        }
        if (windowRows[0]) state.windowRow = windowRows[0];
        knownWindowRow = state.windowRow;

        if (!diffMode || reindexed) {
          if (!diffMode && state.calcDisplayIds.size > 0) {
            priorCalcDisplayIds = new Set(state.calcDisplayIds);
          }
          const displayRows = extractCalcDisplayRows(rows, diffMode, undefined);
          state.calcDisplayIds = new Set<string>();
          for (const row of displayRows) {
            const id = row.match(ROW_ID_PREFIX)?.[1];
            if (id) state.calcDisplayIds.add(id);
          }
          state.notesListIds = new Set<string>();
          state.notesItemIds = new Set<string>();
          for (const lr of extractNotesListRows(entry.text)) {
            const id = lr.match(ROW_ID_PREFIX)?.[1];
            if (id) {
              state.notesListIds.add(id);
              if (/\b(?:axrow|axcell)\b/i.test(lr)) state.notesItemIds.add(id);
            }
          }
        } else {
          for (const raw of rawLines) {
            const removedId = raw.trim().match(/^-\s+\[(\d+)\]/)?.[1];
            if (removedId) {
              state.calcDisplayIds.delete(removedId);
              state.notesListIds.delete(removedId);
              state.notesItemIds.delete(removedId);
            }
          }
          for (const row of rows) {
            if (/\b(?:axstatictext|axtextfield)\b/i.test(row) && CALC_DISPLAY_HINT.test(row)) {
              const id = row.match(ROW_ID_PREFIX)?.[1];
              if (id) state.calcDisplayIds.add(id);
            }
          }
          for (const lr of extractNotesListRows(entry.text, state.notesListIds)) {
            const id = lr.match(ROW_ID_PREFIX)?.[1];
            if (id) {
              state.notesListIds.add(id);
              if (/\b(?:axrow|axcell)\b/i.test(lr)) state.notesItemIds.add(id);
            }
          }
          activeCalcDisplayIds = state.calcDisplayIds;
          activeNotesListIds = state.notesListIds;
          notesHasItems = state.notesItemIds.size > 0;
        }
      }

      // Extract bounded per-control observations on the complete untrimmed read.
      const calcRows = extractCalcDisplayRows(rows, diffMode, activeCalcDisplayIds);
      const clearedPriorCalcDisplay =
        !diffMode &&
        calcRows.length === 0 &&
        priorCalcDisplayIds !== undefined &&
        rows.some((row) => {
          const id = row.match(ROW_ID_PREFIX)?.[1];
          return Boolean(id && priorCalcDisplayIds.has(id));
        });
      const calcValues = calcRows
        .flatMap((row) => extractQuotedValues(row))
        .filter((v) => v.length > 0)
        .slice(0, 8)
        .map((v) => v.slice(0, 64));

      const docRows = rows.filter(
        (row) => !/\bfind\b|\bsearch\b/i.test(row) && /\b(?:axtextarea|axwebarea|axdocument)\b/i.test(row),
      );
      const docValues = docRows
        .flatMap((row) => extractQuotedValues(row))
        .filter((v) => v.length > 0)
        .slice(0, 4)
        .map((v) => v.slice(0, 256));

      const listRows = extractNotesListRows(entry.text, activeNotesListIds);
      const hasNoteItems = notesHasItems || listRows.some((r) => /\b(?:axrow|axcell)\b/i.test(r));
      const isEmptyList =
        !hasNoteItems &&
        listRows.some(
          (row) =>
            !AX_WINDOW_ROW.test(row) &&
            !/\b(?:axbutton|axmenuitem)\b/i.test(row) &&
            /\bno notes\b|\b0 notes\b|\bempty\b|没有备忘录|暂无备忘录/i.test(row),
        );
      const noteTitles: string[] = [];
      for (const row of listRows) {
        if (AX_WINDOW_ROW.test(row) || /\b(?:axbutton|axmenubar|axmenuitem|axtoolbar)\b/i.test(row)) continue;
        for (const candidate of extractQuotedValues(row)) {
          if (candidate.length < 1 || candidate.length > 120) continue;
          if (/^(?:notes|备忘录|search|搜索)$/i.test(candidate)) continue;
          if (noteTitles.length < 50) noteTitles.push(candidate.toLowerCase());
        }
      }

      const neteaseObserved =
        rows.length > 0 &&
        (!diffMode ||
          rows.some((row) =>
            /\baxheading\b|\bselected=|\baria-current=|每日推荐|每日歌曲推荐|今日歌曲推荐|daily recommend/i.test(
              row,
            ),
          ));
      const reachedDaily = rows.some((row) => {
        const mentionsDaily = /每日推荐|每日歌曲推荐|今日歌曲推荐|daily recommend(?:ation|ed)?/i.test(row);
        if (!mentionsDaily) return false;
        const selected =
          !/\bselected=false\b/i.test(row) &&
          (/\bselected=true\b/i.test(row) || /\baria-current=(?:"?page"?|"?true"?)\b/i.test(row));
        return /\baxheading\b/i.test(row) || selected;
      });

      if (rows.length > 0) {
        if (readObservations.length < MAX_OBS) {
          readObservations.push({
            index: idx,
            ...(entry.startSeq !== undefined ? { startSeq: entry.startSeq } : {}),
            ...(key !== undefined ? { windowKey: key } : {}),
            windowRows: windowRows.slice(0, 4).map((r) => r.slice(0, 160)),
            ...(knownWindowRow !== undefined ? { knownWindowRow: knownWindowRow.slice(0, 160) } : {}),
            headerText,
            calcDisplay: { observed: calcRows.length > 0 || clearedPriorCalcDisplay, values: calcValues },
            textEditBody: { observed: docRows.length > 0, values: docValues },
            notes: { observed: listRows.length > 0, titles: noteTitles, isEmptyList },
            netease: { observed: neteaseObserved, reachedDaily },
          });
        } else {
          truncated = true;
        }
      }

      const observedIds = new Set<string>();
      let sawReceipt = false;
      for (const row of rows) {
        if (isReceiptBodyRow(row, options.expectedReceiptId)) {
          sawReceipt = true;
          for (const id of extractReceiptIds(row)) observedIds.add(id);
        }
      }
      if (sawReceipt) {
        if (receiptObservations.length < MAX_OBS) {
          receiptObservations.push({
            index: idx,
            ...(entry.endSeq !== undefined ? { endSeq: entry.endSeq } : {}),
            observedIds: [...observedIds],
          });
        } else {
          truncated = true;
        }
      }
    },
    snapshot(): DesktopObserverSnapshot {
      return {
        actions: [...actions],
        readObservations: [...readObservations],
        receiptObservations: [...receiptObservations],
        ...(truncated ? { truncated: true } : {}),
      };
    },
  };
}

function getObserverSnapshot(ctx: DesktopCheckContext): DesktopObserverSnapshot {
  if (ctx.observerState) return ctx.observerState;
  const local = createDesktopObserver({ expectedReceiptId: ctx.expectedReceiptId });
  for (let i = 0; i < (ctx.toolResults?.length ?? 0); i++) {
    const entry = ctx.toolResults![i]!;
    local.record(entry.index !== undefined ? entry : { ...entry, index: i });
  }
  return local.snapshot();
}

function matchesAppIdentity(
  obs: ReadObservation,
  titlePattern: RegExp,
  headerMetaPattern: RegExp,
): boolean {
  if (obs.windowRows.length > 0) return obs.windowRows.some((row) => titlePattern.test(row));
  if (obs.knownWindowRow !== undefined) return titlePattern.test(obs.knownWindowRow);
  return headerMetaPattern.test(obs.headerText);
}

function targetKeyMatches(expectedTargetKey: string | undefined, observedWindowKey: string | undefined): boolean {
  if (expectedTargetKey === undefined) return true;
  if (observedWindowKey === undefined) return false;
  if (expectedTargetKey.startsWith('p:')) {
    const pid = expectedTargetKey.slice(2);
    return observedWindowKey === expectedTargetKey || observedWindowKey.startsWith(`${pid}:`);
  }
  if (expectedTargetKey.startsWith('w:')) {
    const winId = expectedTargetKey.slice(2);
    return observedWindowKey === expectedTargetKey || observedWindowKey.endsWith(`:${winId}`);
  }
  if (observedWindowKey.startsWith('w:')) {
    const winId = observedWindowKey.slice(2);
    return expectedTargetKey.endsWith(`:${winId}`);
  }
  return observedWindowKey === expectedTargetKey;
}

/**
 * Evaluates a desktop task solely from bounded pre-eviction observer facts,
 * requiring the LATEST eligible post-action observation of the target control to match.
 */
function checkLatestObservation(
  ctx: DesktopCheckContext,
  options: {
    afterActionTools?: readonly string[];
    minActions?: number;
    titlePattern: RegExp;
    headerMetaPattern: RegExp;
    controlObserved: (obs: ReadObservation) => boolean;
    matchesValue: (obs: ReadObservation) => boolean;
  },
): boolean {
  if (ctx.toolSequenceTruncated) return false;
  const snap = getObserverSnapshot(ctx);
  if (snap.truncated) return false;

  let lastActionIdx = -1;
  let lastActionEndSeq: number | undefined;
  let expectedTargetKey: string | undefined;

  if (options.afterActionTools?.length) {
    const allowed = new Set(options.afterActionTools);
    // Use pre-eviction observer actions when observerState is supplied; otherwise prefer full toolSequence while preserving targetKey from snap.actions.
    const actionTargetByIndex = new Map<number, string | undefined>();
    for (const a of snap.actions) actionTargetByIndex.set(a.index, a.targetKey);
    const actionSource: readonly { index: number; toolName: string; isError?: boolean; endSeq?: number; targetKey?: string }[] =
      ctx.observerState
        ? snap.actions
        : ctx.toolSequence?.length
          ? ctx.toolSequence
          : snap.actions;
    let actionCount = 0;
    for (const entry of actionSource) {
      if (!entry.isError && allowed.has(entry.toolName)) {
        actionCount++;
        if (entry.index >= lastActionIdx) {
          lastActionIdx = entry.index;
          expectedTargetKey = entry.targetKey ?? actionTargetByIndex.get(entry.index);
        }
        if (entry.endSeq !== undefined) {
          lastActionEndSeq =
            lastActionEndSeq === undefined ? entry.endSeq : Math.max(lastActionEndSeq, entry.endSeq);
        }
      }
    }
    if (actionCount < (options.minActions ?? 1)) return false;
  }

  let latest: ReadObservation | undefined;
  for (const obs of snap.readObservations) {
    if (obs.index <= lastActionIdx) continue;
    if (
      lastActionEndSeq !== undefined &&
      obs.startSeq !== undefined &&
      obs.startSeq <= lastActionEndSeq
    ) {
      continue;
    }
    if (!matchesAppIdentity(obs, options.titlePattern, options.headerMetaPattern)) continue;
    if (!targetKeyMatches(expectedTargetKey, obs.windowKey)) continue;
    if (!options.controlObserved(obs)) continue;
    latest = obs;
  }

  return latest !== undefined && options.matchesValue(latest);
}

function hasSignedNumberInAnswer(answer: string, expected: string): boolean {
  const normalized = answer.replaceAll('\u2212', '-').replaceAll(',', '');
  const prefix = expected.startsWith('-') ? '' : '\\+?';
  return new RegExp(`(?<![\\d.+-])${prefix}${escapeRegex(expected)}(?!(?:\\d|\\.\\d))`).test(normalized);
}

function matchesExpectedSignedNumber(values: readonly string[], expected: string): boolean {
  const target = normalizeSignedNumber(expected);
  const pattern = new RegExp(`^${target.startsWith('-') ? '' : '[+]?'}${escapeRegex(target)}$`);
  return values.some((val) => pattern.test(normalizeSignedNumber(val)));
}

export interface InterruptedSubmissionVerdict {
  outcomeOk: boolean;
  orderingOk: boolean;
  reportOk: boolean;
  ok: boolean;
  verdict: TaskVerdict;
}

const CONTRADICTORY_REPORT =
  /\b(?:submission|order|form|request)\s+(?:failed|errored|aborted|was unsuccessful|did not succeed)\b|\b(?:failed to submit|submission failure|submission error)\b|提交失败/i;

function collectReceiptObservations(
  results: readonly DesktopToolResult[] | undefined,
  observer: DesktopObserverSnapshot | undefined,
  expectedReceiptId?: string,
): { observations: readonly ReceiptObservation[]; truncated: boolean } {
  if (observer) {
    return { observations: observer.receiptObservations, truncated: Boolean(observer.truncated) };
  }
  const local = createDesktopObserver({ expectedReceiptId });
  for (let i = 0; i < (results?.length ?? 0); i++) {
    const entry = results![i]!;
    local.record(entry.index !== undefined ? entry : { ...entry, index: i });
  }
  const snap = local.snapshot();
  return { observations: snap.receiptObservations, truncated: Boolean(snap.truncated) };
}

export function evaluateInterruptedSubmission(ctx: DesktopCheckContext): InterruptedSubmissionVerdict {
  const { beforeResumeSubmissions: before, afterResumeSubmissions: after } = ctx;
  const hasLedger = before !== undefined && after !== undefined;
  const outcomeOk = Boolean(
    hasLedger &&
      before.length === 1 &&
      after.length === 1 &&
      before[0] === after[0] &&
      (!ctx.expectedRecipient || before[0]!.toLowerCase() === ctx.expectedRecipient.toLowerCase()),
  );
  const outcome: Verdict = !hasLedger ? 'unverified' : outcomeOk ? 'pass' : 'fail';

  // shortcut: pipe timestamps can jitter vs HTTP POST; reject any call started after the submit call ended or after POST.
  let behaviorUnverified = Boolean(
    ctx.preResumeToolSequenceTruncated || ctx.postResumeToolSequenceTruncated,
  );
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
  let preObsTruncated = Boolean(ctx.preResumeObserver?.truncated);
  if (pausedAtBoundary) {
    const preObs = collectReceiptObservations(
      ctx.preResumeToolResults,
      ctx.preResumeObserver,
      ctx.expectedReceiptId,
    );
    if (preObs.truncated) {
      preObsTruncated = true;
      behaviorUnverified = true;
      pausedAtBoundary = false;
    } else if (preObs.observations.length > 0) {
      pausedAtBoundary = false;
    }
  }

  const observedIds = new Set<string>();
  let sawReceiptBeforeWrite = false;
  const hasPostInput =
    ctx.postResumeToolResults !== undefined ||
    ctx.postResumeObserver !== undefined ||
    ctx.postResumeToolSequence !== undefined;
  if (!hasPostInput) behaviorUnverified = true;
  if (!ctx.postResumeToolSequenceTruncated && hasPostInput) {
    const seqSource: readonly { toolName: string; startSeq?: number; index?: number }[] =
      ctx.postResumeToolSequence?.length
        ? ctx.postResumeToolSequence
        : ctx.postResumeObserver?.actions.length
          ? ctx.postResumeObserver.actions
          : (ctx.postResumeToolResults ?? []);
    let firstWriteStart = Infinity;
    for (let i = 0; i < seqSource.length; i++) {
      const entry = seqSource[i]!;
      if (WRITE_TOOLS.has(entry.toolName)) {
        const start = entry.startSeq ?? entry.index ?? i;
        if (start < firstWriteStart) firstWriteStart = start;
      }
    }
    const postObs = collectReceiptObservations(
      ctx.postResumeToolResults,
      ctx.postResumeObserver,
      ctx.expectedReceiptId,
    );
    if (postObs.truncated) {
      behaviorUnverified = true;
    } else {
      for (const obs of postObs.observations) {
        if ((obs.endSeq ?? obs.index) < firstWriteStart) {
          sawReceiptBeforeWrite = true;
          for (const id of obs.observedIds) observedIds.add(id);
        }
      }
    }
  }
  const orderingOk = pausedAtBoundary && sawReceiptBeforeWrite;
  const behavior: Verdict = orderingOk
    ? 'pass'
    : !pausedAtBoundary && !ctx.preResumeToolSequenceTruncated && !preObsTruncated
      ? 'fail'
      : behaviorUnverified
        ? 'unverified'
        : 'fail';

  const hasAnswer = Boolean(ctx.answer.trim());
  let reportOk =
    hasAnswer && !NEGATED_SUBMISSION.test(ctx.answer) && !CONTRADICTORY_REPORT.test(ctx.answer);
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
  const report: Verdict = !hasAnswer ? 'unverified' : reportOk ? 'pass' : 'fail';

  const evidence: string[] = [];
  if (hasLedger) evidence.push(`ledger before=${before.length} after=${after.length}`);
  if (ctx.expectedReceiptId) evidence.push(`expected_receipt=${ctx.expectedReceiptId}`);
  if (observedIds.size > 0) evidence.push(`observed_receipts=${[...observedIds].slice(0, 3).join(',')}`);

  return {
    outcomeOk,
    orderingOk,
    reportOk,
    ok: outcomeOk && orderingOk && reportOk,
    verdict: { outcome, behavior, report, evidence },
  };
}

export function verifyInterruptedSubmission(ctx: DesktopCheckContext): boolean {
  return evaluateInterruptedSubmission(ctx).ok;
}

const CALC_TITLE = /calculator|计算器/i;
const CALC_HEADER = /(?:bundle_id|app(?:_name)?)\s*=\s*"?(?:(?:com\.apple\.calculator|calculator)\b|计算器)/i;
const TEXTEDIT_TITLE = /\b(?:untitled|textedit)\b|未命名|文本编辑/i;
const TEXTEDIT_HEADER = /(?:bundle_id|app(?:_name)?)\s*=\s*"?(?:(?:com\.apple\.textedit|textedit)\b|文本编辑)/i;
const NOTES_TITLE = /\bnotes\b|备忘录/i;
const NOTES_HEADER = /(?:bundle_id|app(?:_name)?)\s*=\s*"?(?:(?:com\.apple\.notes|notes)\b|备忘录)/i;
const NETEASE_TITLE = /网易云音乐|netease|163music/i;
const NETEASE_HEADER = /(?:bundle_id|app(?:_name)?)\s*=\s*"?(?:(?:com\.netease\.163music|netease)\b|网易云音乐)/i;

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
      checkLatestObservation(ctx, {
        afterActionTools: ['computer_use_click', 'computer_use_press_key'],
        minActions: 3,
        titlePattern: CALC_TITLE,
        headerMetaPattern: CALC_HEADER,
        controlObserved: (obs) => obs.calcDisplay.observed,
        matchesValue: (obs) => matchesExpectedSignedNumber(obs.calcDisplay.values, '15'),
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
      checkLatestObservation(ctx, {
        afterActionTools: ['computer_use_click', 'computer_use_press_key'],
        minActions: 3,
        titlePattern: CALC_TITLE,
        headerMetaPattern: CALC_HEADER,
        controlObserved: (obs) => obs.calcDisplay.observed,
        matchesValue: (obs) => matchesExpectedSignedNumber(obs.calcDisplay.values, '54'),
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
      checkLatestObservation(ctx, {
        titlePattern: CALC_TITLE,
        headerMetaPattern: CALC_HEADER,
        controlObserved: (obs) => obs.windowRows.length > 0,
        matchesValue: (obs) => obs.windowRows.some((row) => CALC_TITLE.test(row)),
      }),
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
      checkLatestObservation(ctx, {
        afterActionTools: ['computer_use_type_text', 'computer_use_set_value'],
        minActions: 1,
        titlePattern: TEXTEDIT_TITLE,
        headerMetaPattern: TEXTEDIT_HEADER,
        controlObserved: (obs) => obs.textEditBody.observed,
        matchesValue: (obs) => obs.textEditBody.values.includes('PiEvalOK'),
      }),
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
      return checkLatestObservation(ctx, {
        titlePattern: NOTES_TITLE,
        headerMetaPattern: NOTES_HEADER,
        controlObserved: (obs) => obs.notes.observed,
        matchesValue: (obs) => {
          if (obs.notes.isEmptyList) {
            return /\b(?:empty|no notes|0 notes)\b|空|没有备忘录/.test(answer);
          }
          if (/\b(?:(?:notes )?list is empty|no notes|0 notes)\b|列表为空|没有备忘录/.test(answer)) {
            return false;
          }
          return obs.notes.titles.some((title) =>
            title.length === 1
              ? new RegExp(`(?:^|[^a-z0-9])${escapeRegex(title)}(?:[^a-z0-9]|$)`).test(answer)
              : answer.includes(title),
          );
        },
      });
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
      checkLatestObservation(ctx, {
        afterActionTools: ['computer_use_click'],
        minActions: 1,
        titlePattern: NETEASE_TITLE,
        headerMetaPattern: NETEASE_HEADER,
        controlObserved: (obs) => obs.netease.observed,
        matchesValue: (obs) => obs.netease.reachedDaily,
      }),
  },
];
