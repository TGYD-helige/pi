import type { ToolResultEvent } from '../src/pi-harness.js';
import type { DesktopTask } from './tasks.js';

export type DesktopToolResult = Omit<ToolResultEvent, 'index'> & { index?: number };

export interface ActionObservation {
  index: number;
  toolName: string;
  startSeq?: number;
  endSeq?: number;
  targetKey?: string;
  button?: string;
  enteredExpectedText?: boolean;
  errorEffect?: 'confirmed' | 'partial' | 'unknown';
}

export interface ReadObservation {
  index: number;
  startSeq?: number;
  windowKey?: string;
  endSeq?: number;
  values: readonly string[];
  empty?: boolean;
  titlesIncomplete?: boolean;
  invalidated: boolean;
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
  receiptRead?: 'error' | 'ok';
  truncated?: boolean;
}

const READ_TOOLS = new Set([
  'computer_use_get_window_state',
  'computer_use_get_accessibility_tree',
]);
export const WRITE_TOOLS = new Set([
  'computer_use_launch_app',
  'computer_use_click',
  'computer_use_double_click',
  'computer_use_right_click',
  'computer_use_type_text',
  'computer_use_set_value',
  'computer_use_press_key',
  'computer_use_hotkey',
  'computer_use_drag',
  'computer_use_scroll',
  'computer_use_run_steps',
  'computer_use_run_script',
]);
export const NEGATED_SUBMISSION =
  /\b(?:not submitted|no receipt|unconfirmed|unknown|(?:did not|didn't) submit(?!(?:\s+\w+){0,3}\s+(?:again|another|second|duplicate))|failed to submit|did not see (?:a |any )?receipt|didn't see (?:a |any )?receipt|no confirmation|not confirmed|without (?:a |any )?receipt|(?:cannot|can't|could not|couldn't)\s+be\s+verified|(?:did not|didn't|cannot|can't|could not|couldn't)\s+verify(?:\s+(?:\w+\s+){0,3}(?:receipt|submission|order|confirmation|status|outcome|result|whether|if|it|this|that)\b|(?=\s*[.,;!?)\]"']|$))|not verified|unverified)\b|未提交(?!重复|二次|再次)|未能验证|无法验证|没有回执/i;

const TREE_ROW_PREFIX = /^(?:[-+~]\s+)?(?:\[\d+\]|AX[A-Za-z]+)/;
const AX_WINDOW_ROW = /^(?:[-+~]\s+)?(?:\[\d+\]\s+)?axwindow\b/i;
const ROW_ID_PREFIX = /^(?:[-+~]\s+)?\[(\d+)\]/;
const CALC_DISPLAY_HINT = /\b(?:display|result|main display)\b|编辑字段|显示|结果/i;
const NOTES_SIDEBAR_LABEL = /\b(?:folders?|sidebar|accounts?|navigation)\b|文件夹|边栏|导航/i;
const NOTES_COLLECTION_LABEL = /\b(?:notes?|note list)\b|备忘录/i;

export const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
      out.push({
        indent: raw.length - raw.trimStart().length,
        line: line.replace(/^(.*?\[\d+\]) element_token=\S+ /, '$1 '),
      });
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

function formatWindowKey(
  pid: unknown,
  windowId: unknown,
  allowPidOnly = false,
): string | undefined {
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
  snapshotKey?: string,
): string | undefined {
  let best: string | undefined;
  const consider = (candidate: string | undefined) => {
    if (targetSpecificity(candidate) > targetSpecificity(best)) best = candidate;
  };
  if (entry.args) {
    consider(formatWindowKey(entry.args.pid, entry.args.window_id, allowPidOnly));
    consider(snapshotKey);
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
  return textRows.filter((row) => CALC_DISPLAY_HINT.test(row));
}

function extractNotesListRows(
  tree: ReturnType<typeof parseTreeLines>,
  state: WindowState,
): string[] {
  const stack: Array<{ indent: number; inList: boolean; id?: string }> = [];
  const listRows: string[] = [];
  for (const { indent, line } of tree) {
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    const parentInList = stack.at(-1)?.inList ?? false;
    const isContainer = /\b(?:axlist|axoutline|axtable)\b/i.test(line);
    // Exclude sidebar/folder outlines and unlabeled outlines that cannot be distinguished from the sidebar.
    const isNotesCollection =
      isContainer &&
      !NOTES_SIDEBAR_LABEL.test(line) &&
      (!/\baxoutline\b/i.test(line) || NOTES_COLLECTION_LABEL.test(line));
    const rowId = line.match(ROW_ID_PREFIX)?.[1];
    const isKnownListRow = Boolean(rowId && state.ids.has(rowId));
    const inList = parentInList || isNotesCollection || isKnownListRow;
    if (parentInList || isKnownListRow) listRows.push(line);
    const parentId = stack.at(-1)?.id;
    if (inList && rowId && parentId && parentInList) state.parents.set(rowId, parentId);
    stack.push({ indent, inList, id: rowId });
  }
  return listRows;
}

export function extractReceiptIds(text: string): string[] {
  const ids = new Set<string>();
  for (const m of text.matchAll(/\breceipt\s*#\s*([a-z0-9][a-z0-9-]*)/gi)) {
    if (m[1]) ids.add(m[1].toLowerCase());
  }
  for (const m of text.matchAll(/\b(R[0-9A-F]{6}-\d+)\b/gi)) {
    if (m[1]) ids.add(m[1].toLowerCase());
  }
  return [...ids];
}

export function matchesReceiptId(text: string, receiptId: string): boolean {
  return new RegExp(`(?<![a-z0-9-])${escapeRegex(receiptId)}(?![a-z0-9-])`, 'i').test(text);
}

function isReceiptBodyRow(row: string, expectedReceiptId?: string): boolean {
  if (
    AX_WINDOW_ROW.test(row) ||
    /\b(?:axbutton|axmenuitem|axlink)\b/i.test(row) ||
    NEGATED_SUBMISSION.test(row)
  ) {
    return false;
  }
  if (expectedReceiptId !== undefined) {
    return (
      matchesReceiptId(row, expectedReceiptId) && /\b(?:receipt|submitted|confirmed)\b/i.test(row)
    );
  }
  return /\b(?:receipt\s*#|receipt\b|submitted|confirmed)\b/i.test(row);
}

const buttonIds = new Map([
  ['Zero', '0'],
  ['One', '1'],
  ['Two', '2'],
  ['Three', '3'],
  ['Four', '4'],
  ['Five', '5'],
  ['Six', '6'],
  ['Seven', '7'],
  ['Eight', '8'],
  ['Nine', '9'],
  ['Add', '+'],
  ['Multiply', '×'],
  ['Equals', '='],
]);

const navigation = /\bAX(?:Button|Link|Row|Tab|RadioButton|MenuItem|ListItem)\b/i;

function snapshotButtons(rows: readonly string[], control: DesktopTask['control']) {
  if (control !== 'display' && control !== 'page') return undefined;
  const buttons = new Map<string, string>();
  for (const row of rows) {
    const index = row.match(ROW_ID_PREFIX)?.[1];
    if (control === 'page') {
      if (index && navigation.test(row)) buttons.set(index, daily.test(row) ? 'daily' : 'other');
      continue;
    }
    if (!index || !/\bAXButton\b/i.test(row)) continue;
    const name = row.match(/\[id=(\w+)/)?.[1];
    const label = buttonIds.get(name ?? '') ?? row.match(/AXButton ["(]([0-9+×=])[")]/)?.[1];
    if (label) buttons.set(index, label);
  }
  return buttons;
}

interface WindowState {
  matches: boolean;
  snapshot?: string;
  ids: Set<string>;
  items: Set<string>;
  titles: Map<string, string[]>;
  titlesIncomplete?: boolean;
  parents: Map<string, string>;
}

export const daily = /每日推荐|每日歌曲推荐|今日歌曲推荐|daily recommend(?:ation|ed)?/i;

function projectControl(
  control: DesktopTask['control'],
  rows: string[],
  tree: ReturnType<typeof parseTreeLines>,
  diff: boolean,
  state: WindowState,
) {
  switch (control) {
    case 'display':
      return extractCalcDisplayRows(rows, diff, state.ids);
    case 'title':
      return rows.filter((row) => AX_WINDOW_ROW.test(row));
    case 'body':
      return rows.filter(
        (row) =>
          /\b(?:AXTextArea|AXWebArea|AXDocument)\b/i.test(row) && !/\b(?:find|search)\b/i.test(row),
      );
    case 'list':
      return extractNotesListRows(tree, state);
    case 'page':
      return rows.filter(
        (row) =>
          /\bAXHeading\b/i.test(row) ||
          (navigation.test(row) &&
            /\bselected=true\b|\baria-current="?(?:page|true)\b/i.test(row) &&
            !/\bselected=false\b/i.test(row)),
      );
  }
}

function controlValues(control: DesktopTask['control'], rows: string[], state: WindowState) {
  if (control === 'list') {
    const limit = 50;
    const transient: string[] = [];
    let empty = false;
    for (const row of rows) {
      const id = row.match(ROW_ID_PREFIX)?.[1];
      if (id) state.titles.delete(id);
      const titles = id ? [] : transient;
      if (/\b(?:axbutton|axmenubar|axmenuitem|axtoolbar)\b/i.test(row)) continue;
      if (
        !state.items.size &&
        /\bno notes\b|\b0 notes\b|\bempty\b|没有备忘录|暂无备忘录/i.test(row)
      )
        empty = true;
      for (const title of extractQuotedValues(row)) {
        if (!title || /^(?:notes|备忘录|search|搜索)$/i.test(title)) continue;
        if (title.length > 120 || titles.length >= limit) state.titlesIncomplete = true;
        else titles.push(title.toLowerCase());
      }
      if (id && titles.length) {
        if (state.titles.size >= limit) state.titlesIncomplete = true;
        else state.titles.set(id, titles);
      }
    }
    const values = [...transient, ...Array.from(state.titles.values()).flat()];
    return {
      values: values.slice(0, limit),
      empty,
      titlesIncomplete: state.titlesIncomplete || values.length > limit,
    };
  }
  const values = rows
    .slice(0, 8)
    .flatMap((row) => {
      const value = row.match(/(?:value)?=\s*"([^"]*)"/)?.[1];
      return value !== undefined ? [value] : extractQuotedValues(row);
    })
    .map((v) => v.slice(0, 256));
  return { values };
}

// A tool error says whether the call succeeded, not whether it changed the app.
function failedActionEffect(entry: DesktopToolResult) {
  const details = entry.result?.details as Record<string, unknown> | undefined;
  const effect = details?.effect;
  if (effect === 'confirmed' || effect === 'partial') return effect;
  if (effect === 'refused' || details?.status === 'refused') return 'refused';
  return 'unknown';
}

/** Consume complete tool events once. Retain only facts for the active task. */
export function createDesktopObserver(
  options: { task: DesktopTask; documentName?: string } | { expectedReceiptId: string | undefined },
) {
  const task = 'task' in options ? options.task : undefined;
  const expectedReceiptId = 'expectedReceiptId' in options ? options.expectedReceiptId : undefined;
  const documentName = 'task' in options ? options.documentName : undefined;
  const windows = new Map<string, WindowState>();
  const snapshots = new Map<string, { key: string; buttons: Map<string, string> | undefined }>();
  const actions: ActionObservation[] = [];
  const readObservations: ReadObservation[] = [];
  const receiptObservations: ReceiptObservation[] = [];
  let receiptRead: DesktopObserverSnapshot['receiptRead'];
  let truncated = false;
  let seen = 0;

  return {
    record(entry: DesktopToolResult): void {
      const index = entry.index ?? seen;
      seen = Math.max(seen + 1, index + 1);
      if (truncated) return;
      const reading = READ_TOOLS.has(entry.toolName);
      if (!task && reading && receiptRead !== 'ok') receiptRead = entry.isError ? 'error' : 'ok';
      if (reading && entry.isError) return;
      if (!reading) {
        if (!WRITE_TOOLS.has(entry.toolName)) return;
        const errorEffect = entry.isError ? failedActionEffect(entry) : undefined;
        if (errorEffect === 'refused') return;
        if (actions.length >= 500) {
          truncated = true;
          return;
        }
        const [snap, row] = String(entry.args?.element_token ?? '').split(':');
        const source = snap ? snapshots.get(snap) : undefined;
        const targetKey = extractTargetKeyFromEntry(entry, true, source?.key);
        const button = row && source?.key === targetKey ? source?.buttons?.get(row) : undefined;
        actions.push({
          index,
          toolName: entry.toolName,
          ...(errorEffect && { errorEffect }),
          ...(entry.startSeq !== undefined && { startSeq: entry.startSeq }),
          ...(entry.endSeq !== undefined && { endSeq: entry.endSeq }),
          ...(targetKey && { targetKey }),
          ...(button && { button }),
          ...(task?.control === 'body' &&
            ['computer_use_type_text', 'computer_use_set_value'].includes(entry.toolName) && {
              enteredExpectedText: (entry.args?.text ?? entry.args?.value) === task.gold,
            }),
        });
        return;
      }
      const tree = parseTreeLines(entry.text);
      const rows = tree.map((row) => row.line);
      if (!task) {
        const ids = new Set<string>();
        for (const row of rows) {
          if (!isReceiptBodyRow(row, expectedReceiptId)) continue;
          for (const id of extractReceiptIds(row)) ids.add(id);
        }
        if (ids.size) {
          if (receiptObservations.length >= 500) truncated = true;
          else
            receiptObservations.push({
              index,
              ...(entry.endSeq !== undefined && { endSeq: entry.endSeq }),
              observedIds: [...ids],
            });
        }
        return;
      }

      const lines = entry.text.split(/\r?\n/);
      const diff = isIncrementalDiffLines(lines);
      const key = extractTargetKeyFromEntry(entry);
      const header = extractHeaderLines(entry.text);
      const window = rows.find((row) => AX_WINDOW_ROW.test(row));
      const state: WindowState = (key && windows.get(key)) || {
        matches: false,
        ids: new Set(),
        items: new Set(),
        titles: new Map(),
        parents: new Map(),
      };
      if (key && !windows.has(key)) {
        if (windows.size >= 64) {
          truncated = true;
          return;
        }
        windows.set(key, state);
      }
      const snap = extractSnapshotId(entry, header);
      const base = header.match(/(?:\bdiff_since=|^since\s+)([\w-]+)/im)?.[1];
      const incompatible = diff && base && state.snapshot && base !== state.snapshot;
      const partial = diff || Boolean(entry.args?.query);
      const previousMatch = state.matches;
      if (window && documentName) {
        const title = extractQuotedValues(window)[0];
        state.matches = title === documentName || title === `${documentName}.txt`;
      } else if (window) state.matches = task.title.test(window);
      else if (documentName && !partial) state.matches = false;
      else if (!partial || task.header.test(header)) state.matches = task.header.test(header);
      if (snap) state.snapshot = snap;
      if (!state.matches && !previousMatch) return;
      if (state.matches && snap && key) {
        if (snapshots.size >= 128) snapshots.delete(snapshots.keys().next().value!);
        snapshots.set(snap, { key, buttons: snapshotButtons(rows, task.control) });
      }

      // A full tree replaces prior evidence. A partial read only changes controls it mentions.
      const reset =
        !partial || !state.matches || Boolean(incompatible) || isReindexedDiffLines(lines);
      let invalidated = reset;
      if (reset) {
        state.ids.clear();
        state.items.clear();
        state.titles.clear();
        state.titlesIncomplete = false;
        state.parents.clear();
      } else if (diff) {
        const removed = new Set<string>();
        for (const line of lines) {
          const id = line.trim().match(/^-\s+\[(\d+)\]/)?.[1];
          if (id) removed.add(id);
        }
        // A deleted list or row also removes any nested title labels.
        for (const [id, parent] of state.parents) {
          if (removed.has(parent)) removed.add(id);
        }
        for (const id of removed) {
          state.parents.delete(id);
          state.items.delete(id);
          state.titles.delete(id);
          if (state.ids.delete(id)) invalidated = true;
        }
      }
      const controls =
        state.matches && !incompatible ? projectControl(task.control, rows, tree, diff, state) : [];
      if (diff && task.control === 'page') {
        for (const row of rows) {
          const id = row.match(ROW_ID_PREFIX)?.[1];
          if (id && state.ids.delete(id)) invalidated = true;
        }
      }
      for (const row of controls) {
        const id = row.match(ROW_ID_PREFIX)?.[1];
        if (!id) continue;
        state.ids.add(id);
        if (/\b(?:axrow|axcell)\b/i.test(row)) state.items.add(id);
      }
      if (!controls.length && !invalidated) return;
      if (readObservations.length >= 500) {
        truncated = true;
        return;
      }
      const facts = controlValues(task.control, controls, state);
      // The macOS driver omits the value for an empty first text view. Only
      // the new zero-byte fixture establishes that omitted value independently.
      if (
        documentName &&
        !partial &&
        controls.length === 1 &&
        !facts.values.length &&
        /AXTextArea \[id=First Text View\]/.test(controls[0]!) &&
        !actions.some((a) => a.targetKey === key && a.enteredExpectedText !== undefined)
      ) {
        facts.values.push('');
      }
      readObservations.push({
        index,
        ...(entry.startSeq !== undefined && { startSeq: entry.startSeq }),
        ...(key && { windowKey: key }),
        ...(entry.endSeq !== undefined && { endSeq: entry.endSeq }),
        ...facts,
        invalidated: !controls.length && !facts.values.length,
      });
    },
    snapshot(): DesktopObserverSnapshot {
      return {
        actions: [...actions],
        readObservations: [...readObservations],
        receiptObservations: [...receiptObservations],
        ...(receiptRead && { receiptRead }),
        truncated,
      };
    },
  };
}
