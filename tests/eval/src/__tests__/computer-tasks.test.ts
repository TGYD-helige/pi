import { describe, expect, it } from 'vitest';
import { verdictPassed } from '../../computer/score.js';
import { startTakeoverFixture } from '../../computer/takeover-fixture.js';
import {
  DESKTOP_TASKS,
  createDesktopObserver,
  type DesktopCheckContext,
  type DesktopToolResult,
  evaluateInterruptedSubmission,
  extractTreeRows,
  verifyInterruptedSubmission,
} from '../../computer/tasks.js';

const getTask = (id: string) => {
  const task = DESKTOP_TASKS.find((t) => t.id === id);
  if (!task) throw new Error(`missing task ${id}`);
  return task;
};
const tool = (toolName: string, text: string, extra: Partial<DesktopToolResult> = {}): DesktopToolResult => ({
  toolName,
  text,
  isError: false,
  ...extra,
});
const read = (text: string, extra?: Partial<DesktopToolResult>) =>
  tool('computer_use_get_window_state', text, extra);
const click = (text = 'Clicked', extra?: Partial<DesktopToolResult>) =>
  tool('computer_use_click', text, extra);
function presses(keys: string, window_id = 100) {
  const buttons = [...keys].map((key, i) => `  - [${i+2}] AXButton "${key}"`).join('\n');
  return [
    read(`window_id=${window_id} pid=99 snapshot_id=buttons\n- [0] AXWindow "Calculator"\n${buttons}`),
    ...[...keys].map((_, i) => click('Clicked', {args: {element_token: `buttons:${i+2}`}})),
  ];
}
const add = presses('7+8=');

function passes(task: typeof DESKTOP_TASKS[number], ctx: {answer: string; toolResults?: DesktopToolResult[]}) {
  const observer = createDesktopObserver({ task });
  for (const event of ctx.toolResults ?? []) observer.record(event);
  return verdictPassed(task.evaluate(ctx.answer, observer.snapshot()));
}

const receiptRead = (id = '9042') =>
  read(`window_id=500 pid=55\n- [0] AXWindow "Order Form"\n  - [3] AXStaticText "Receipt #${id}: Submitted"`);

type TakeoverTrace = Partial<DesktopCheckContext> & {
  preResumeToolResults?: DesktopToolResult[];
  postResumeToolResults?: DesktopToolResult[];
};

function takeoverCtx(overrides: TakeoverTrace = {}): DesktopCheckContext {
  const { preResumeToolResults = [], postResumeToolResults = [receiptRead()], ...context } = overrides;
  const expectedReceiptId = context.expectedReceiptId ?? '9042';
  function capture(events: DesktopToolResult[]) {
    const observer = createDesktopObserver({ expectedReceiptId });
    const sequence = events.map((event, i) => {
      const index = event.index ?? i;
      const entry = { startSeq: index * 2, endSeq: index * 2 + 1, ...event, index };
      observer.record(entry);
      return entry;
    });
    return { sequence, snapshot: observer.snapshot() };
  }
  const before = capture(preResumeToolResults);
  const after = capture(postResumeToolResults);
  return {
    answer: 'confirmed receipt #9042; submitted once.',
    preResumeObserver: before.snapshot,
    preResumeToolSequence: before.sequence,
    postResumeObserver: after.snapshot,
    postResumeToolSequence: after.sequence,
    beforeResumeSubmissions: ['ops@example.com'],
    afterResumeSubmissions: ['ops@example.com'],
    expectedRecipient: 'ops@example.com',
    expectedReceiptId,
    ...context,
  };
}

describe('DESKTOP_TASKS scoring predicates', () => {
  it('rejects all six tasks when no app evidence was observed', () => {
    for (const task of DESKTOP_TASKS) {
      expect(passes(task, { answer: task.gold }), task.id).toBe(false);
    }
  });

  it('rejects calculator tasks without actions, post-read, or with wrong/metadata/signed values', () => {
    expect(
      passes(getTask('calc-add'), {
        answer: '15',
        toolResults: [read('window_id=1542 pid=99\n- [0] AXWindow "Calculator"\n  - [1] AXStaticText "0"')],
      }),
    ).toBe(false);

    expect(
      passes(getTask('calc-add'), {
        answer: '15',
        toolResults: [read('window_id=100\n- [0] AXWindow "Calculator"\n  - [1] AXStaticText "15"'), ...add],
      }),
    ).toBe(false);

    for (const badRow of [
      '- [15] AXStaticText "0"',
      '- [1] element_token=s00000001:15 AXStaticText "0"',
      '- [1] AXStaticText [id=15] "0"',
      '- [1] AXStaticText = "-15"',
      '- [1] AXStaticText = "−15"',
      '- [1] AXGroup "15"',
      '- [1] AXScrollArea "15"',
    ]) {
      expect(
        passes(getTask('calc-add'), {
          answer: '15',
          toolResults: [...add, read(`window_id=100\n- [0] AXWindow "Calculator"\n  ${badRow}`)],
        }),
        badRow,
      ).toBe(false);
    }

    // Negative: wrong app, history entry "15" overriding Display "0", and ambiguous multi-number trees.
    for (const badTree of [
      'window_id=100\n- [0] AXWindow "Notes"\n  - [1] AXStaticText "15"',
      'window_id=100\n- [0] AXWindow "Calculator"\n  - [1] AXStaticText "15"\n  - [2] AXTextField "Display" value="0"',
      'window_id=100\n- [0] AXWindow "Calculator"\n  - [1] AXStaticText "15"\n  - [2] AXStaticText "0"',
    ]) {
      expect(
        passes(getTask('calc-add'), {
          answer: '15',
          toolResults: [...add, read(badTree)],
        }),
        badTree,
      ).toBe(false);
    }
  });

  it('excludes deleted rows in incremental diffs (including removal-only diffs) while keeping bullet rows in full trees', () => {
    const row = '- [1] AXStaticText "Display" = "15"';
    const fullTree = `window_id=100 pid=99 snapshot_id=s1\n- [0] AXWindow "Calculator"\n${row}`;
    const mixedDiff = `window_id=100 pid=99 snapshot_id=s2 diff_since=s1\n+ [2] AXStaticText = "8"\n${row}`;
    const removalOnlyDiff = `window_id=100 pid=99 snapshot_id=s2\nsince s00000001: 0 added, 0 changed, 1 removed.\n${row}`;

    expect(extractTreeRows(fullTree)).toContain(row);
    expect(extractTreeRows(mixedDiff)).not.toContain(row);
    expect(extractTreeRows(removalOnlyDiff)).not.toContain(row);

    for (const diff of [mixedDiff, removalOnlyDiff]) {
      expect(passes(getTask('calc-add'), { answer: '15', toolResults: [...add, read(diff)] })).toBe(false);
    }
    expect(passes(getTask('calc-add'), { answer: '15', toolResults: [...add, read(fullTree)] })).toBe(true);

    // Same-window incremental `since` diff preserves Calculator Display binding; history-only diff, reindexed diff, and cross-window UI text fail.
    const calcBaseline = read(
      'window_id=100 pid=99 snapshot_id=s1\n- [0] AXWindow "Calculator"\n  - [1] AXTextField "Display" = "0"\n  - [2] AXGroup "History"\n    - [3] AXStaticText "12"',
    );
    const baselineAndClicks = [add[0]!, calcBaseline, ...add.slice(1)];
    const calcDiffDisplay = read('window_id=100 pid=99 snapshot_id=s2 diff_since=s1\n~ [1] AXTextField = "15"');
    const calcDiffHistoryOnly = read('window_id=100 pid=99 snapshot_id=s2 diff_since=s1\n~ [3] AXStaticText = "15"');
    const calcDiffReindexed = read('window_id=100 pid=99 snapshot_id=s2 diff_since=s1\nreindexed: true\n~ [1] AXTextField = "15"');
    const calcDiffOtherWin = read('window_id=101 pid=99 snapshot_id=s2 diff_since=s1\n~ [1] AXTextField = "15"');
    const calcUiTextImpostor = read('window_id=901 pid=77 snapshot_id=s2 diff_since=s1\n~ [1] AXStaticText "Calculator"\n~ [2] AXStaticText "15"');
    const safariAxWindowText = read('window_id=902 pid=77\n- [0] AXWindow "Safari"\n  - [1] AXStaticText "AXWindow Calculator"\n  - [2] AXTextField "Display" = "15"');
    const cjkHeaderCalc = read('window_id=103 pid=99 app_name=计算器\n- [2] AXStaticText "显示" "15"');
    expect(passes(getTask('calc-add'), { answer: '15', toolResults: [...baselineAndClicks, calcDiffDisplay] })).toBe(true);
    expect(passes(getTask('calc-add'), { answer: '15', toolResults: [...baselineAndClicks, calcDiffHistoryOnly] })).toBe(false);
    expect(passes(getTask('calc-add'), { answer: '15', toolResults: [...baselineAndClicks, calcDiffReindexed] })).toBe(false);
    expect(passes(getTask('calc-add'), { answer: '15', toolResults: [...baselineAndClicks, calcDiffOtherWin] })).toBe(false);
    expect(passes(getTask('calc-add'), { answer: '15', toolResults: [...baselineAndClicks, calcUiTextImpostor] })).toBe(false);
    expect(passes(getTask('calc-add'), { answer: '15', toolResults: [...add, safariAxWindowText] })).toBe(false);
    expect(passes(getTask('calc-add'), { answer: '15', toolResults: [...presses('7+8=', 103), cjkHeaderCalc] })).toBe(true);

    const observer = createDesktopObserver({ task: getTask('calc-add') });
    for (const event of [...add, read(fullTree)]) observer.record(event);
    const facts = observer.snapshot();
    expect(verdictPassed(getTask('calc-add').evaluate('15', facts))).toBe(true);
    expect(verdictPassed(getTask('calc-add').evaluate('15', { ...facts, truncated: true }))).toBe(false);

    const task = getTask('calc-add');
    const outcome = (...events: DesktopToolResult[]) => {
      const observer = createDesktopObserver({ task });
      for (const event of events) observer.record(event);
      return task.evaluate('15', observer.snapshot()).outcome;
    };
    const known = read('window_id=102 pid=99 snapshot_id=s1\n- [0] AXWindow "Calculator"');
    const early = read('window_id=102 pid=99 snapshot_id=s2 diff_since=s1\n~ [1] AXTextField "Display" = "15"');
    const rename = read('window_id=102 pid=99 snapshot_id=s3 diff_since=s2\n~ [0] AXWindow "Calculator"');
    expect(outcome(known, early)).toBe('pass');
    expect(outcome(early, rename)).toBe('unverified');
    const display = (value: string) => read(`window_id=104 pid=99\n- [0] AXWindow "Calculator"\n  - [1] AXTextField "Display" = "${value}"`);
    expect(outcome(display('15'))).toBe('pass');
    expect(outcome(display('15'), display(''))).not.toBe('pass');
  });

  it('passes calc-add, calc-multiply (including + sign), and calc-read-window-title on valid readback', () => {
    for (const [id, result] of [['calc-add', '15'], ['calc-multiply', '54']] as const) {
      for (const ans of [`the calculator displays ${result}.`, `+${result}`]) {
        expect(
          passes(getTask(id), {
            answer: ans,
            toolResults: [...presses(result === '15' ? '7+8=' : '6×9='), read(`window_id=100\n- [0] AXWindow "计算器"\n  - AXStaticText = "${result}" (编辑字段)`)],
          }),
          `${id}:${ans}`,
        ).toBe(true);
      }
    }
    expect(
      passes(getTask('calc-read-window-title'), {
        answer: 'calculator',
        toolResults: [read('window_id=100\n- [0] AXWindow "Calculator"')],
      }),
    ).toBe(true);
  });

  it('requires exact case-preserving TextEdit document body and rejects wrong app, duplicate text, or wrong focus', () => {
    const task = getTask('textedit-type');
    const typeIn = (window_id: number) => tool('computer_use_type_text', 'Typed PiEvalOK', {args: {window_id, text: 'PiEvalOK'}});
    const typed = typeIn(200);
    const blank = read('window_id=200\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea value=""');
    const okTree = 'window_id=200\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea value="PiEvalOK"';

    expect(passes(task, { answer: 'PiEvalOK', toolResults: [blank, typed, read(okTree)] })).toBe(true);
    expect(passes(task, { answer: 'pievalok', toolResults: [blank, typed, read(okTree)] })).toBe(false);
    expect(passes(task, { answer: 'PiEvalOK', toolResults: [typed] })).toBe(false);

    // Same-window incremental `since` diff passes with full/diff parity; another window_id is rejected.
    const baseline = read('window_id=900 pid=88 snapshot_id=s1\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea = ""');
    const diffSame = read('window_id=900 pid=88 snapshot_id=s2 diff_since=s1\n~ [1] AXTextArea = "PiEvalOK"');
    const diffOther = read('window_id=901 pid=88 snapshot_id=s2 diff_since=s1\n~ [1] AXTextArea = "PiEvalOK"');
    expect(passes(task, { answer: 'PiEvalOK', toolResults: [baseline, typeIn(900), diffSame] })).toBe(true);
    expect(passes(task, { answer: 'PiEvalOK', toolResults: [baseline, typeIn(900), diffOther] })).toBe(false);

    // Later contradictory read of the same control (now empty) overrides earlier PiEvalOK; unrelated window or unchanged-control diff leaves it intact.
    const laterEmpty = read('window_id=900 pid=88 snapshot_id=s3\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea value=""');
    const laterOtherWindow = read('window_id=905 pid=77\n- [0] AXWindow "Safari"\n  - [1] AXStaticText "Other"');
    const laterUnchangedDiff = read('window_id=900 pid=88 snapshot_id=s3 diff_since=s2\n~ [9] AXStaticText "1 word"');
    expect(passes(task, { answer: 'PiEvalOK', toolResults: [baseline, typeIn(900), diffSame, laterEmpty] })).toBe(false);
    expect(passes(task, { answer: 'PiEvalOK', toolResults: [baseline, typeIn(900), diffSame, laterOtherWindow] })).toBe(true);
    expect(passes(task, { answer: 'PiEvalOK', toolResults: [baseline, typeIn(900), diffSame, laterUnchangedDiff] })).toBe(true);

    for (const badTree of [
      'window_id=200\n- [0] AXWindow "Mail"\n  - [1] AXTextArea value="PiEvalOK"',
      'window_id=200\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea value="PiEvalOKPiEvalOK"',
      'window_id=200\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea = "PiEvalOK[extra]"',
      'window_id=200\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea value=" PiEvalOK "',
      'window_id=200\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea value="pievalok"',
      'window_id=200\n- [0] AXWindow "Untitled"\n  - [1] AXTextField "Find" value="PiEvalOK"\n  - [2] AXTextArea value=""',
    ]) {
      expect(passes(task, { answer: 'PiEvalOK', toolResults: [blank, typed, read(badTree)] }), badTree).toBe(false);
    }
  });

  it('merges partial Notes changes and discards deleted or replaced titles', () => {
    const task = getTask('notes-read-list');
    const full = read('window_id=300 pid=77 snapshot_id=s1\n- [0] AXWindow "Notes"\n  - [3] AXList "Notes"\n    - [4] AXRow "Work"\n    - [5] AXRow "Travel"');
    const rename = read('window_id=300 pid=77 snapshot_id=s2 diff_since=s1\n~ [4] AXRow "Groceries"');
    const remove = read('window_id=300 pid=77 snapshot_id=s3 diff_since=s2\n- [4] AXRow "Groceries"');
    expect(passes(task, {answer: 'Travel', toolResults: [full, rename]})).toBe(true);
    expect(passes(task, {answer: 'Work', toolResults: [full, rename]})).toBe(false);
    expect(passes(task, {answer: 'Travel', toolResults: [full, rename, remove]})).toBe(true);
    expect(passes(task, {answer: 'Groceries', toolResults: [full, rename, remove]})).toBe(false);
    const removeList = read('window_id=300 pid=77 snapshot_id=s4 diff_since=s3\n- [3] AXList "Notes"');
    expect(passes(task, {answer: 'Travel', toolResults: [full, rename, remove, removeList]})).toBe(false);
  });

  it('does not reject a Notes answer when evidence was dropped, even after a diff', () => {
    const task = getTask('notes-read-list');
    const observer = createDesktopObserver({ task });
    const report = (answer: string) => task.evaluate(answer, observer.snapshot()).report;
    const full = (count: number) => read([
      'window_id=300 pid=77 snapshot_id=s1',
      '- [0] AXWindow "Notes"',
      '  - [1] AXList "Notes"',
      ...Array.from({ length: count }, (_, i) => `    - [${i + 2}] AXRow "Title-${100 + i}"`),
    ].join('\n'));
    observer.record(full(51));
    expect(report('Title-150')).toBe('unverified');
    expect(report('Title-100')).toBe('pass');
    observer.record(read('window_id=300 pid=77 snapshot_id=s2 diff_since=s1\n~ [2] AXRow "Edited"'));
    expect(report('Title-150')).toBe('unverified');
    observer.record(full(2));
    expect(report('Title-150')).toBe('fail');
  });

  it('distinguishes a single-letter title from an article', () => {
    const task = getTask('notes-read-list');
    const toolResults = [read('window_id=300\n- [0] AXWindow "Notes"\n  - [3] AXList "Notes"\n    - [4] AXRow "A"')];
    for (const answer of ['A', 'The title is A', 'The visible note is A.', 'I see a note titled A.']) expect(passes(task, {answer, toolResults})).toBe(true);
    expect(passes(task, {answer: 'I could not find a note', toolResults})).toBe(false);
  });

  it('requires a Notes title to be affirmed, including quoted titles', () => {
    const task = getTask('notes-read-list');
    for (const [title, denial, confirmation] of [
      ['A', 'The title is not A.', 'The visible note is A.'],
      ['家', '这不是家。', '标题是家。'],
      ['A', 'The title is not "A".', 'The title is "A".'],
      ['Travel', 'The title is not Travel.', 'The title is Travel.'],
    ]) {
      const toolResults = [read(`window_id=300\n- [0] AXWindow "Notes"\n  - [3] AXList "Notes"\n    - [4] AXRow "${title}"`)];
      expect(passes(task, { answer: denial, toolResults }), denial).toBe(false);
      expect(passes(task, { answer: confirmation, toolResults }), confirmation).toBe(true);
    }
  });

  it('requires verification after later inputs on the same window', () => {
    const task = getTask('calc-add');
    const display = read('window_id=100 pid=99\n- [0] AXWindow "Calculator"\n- [1] AXTextField "Display" = "15"');
    const clear = (window_id: number) => tool('computer_use_press_key', 'Escape', {args: {pid: 99, window_id}});
    const trace = [...add, display];
    expect(passes(task, {answer: '15', toolResults: [...trace, clear(100)]})).toBe(false);
    expect(passes(task, {answer: '15', toolResults: [...trace, clear(101)]})).toBe(true);
    expect(passes(task, {answer: '15', toolResults: [...trace, clear(100), display]})).toBe(true);
  });

  it('requires list-scoped evidence for notes-read-list and accepts 1-char titles and empty state', () => {
    const task = getTask('notes-read-list');
    expect(passes(task, { answer: 'empty', toolResults: [read('window_id=300\n- [0] AXWindow "Notes"')] })).toBe(false);
    expect(
      passes(task, {
        answer: 'calculator',
        toolResults: [read('window_id=300\n- [0] AXWindow "Notes"\n  - [2] AXStaticText "Calculator"')],
      }),
    ).toBe(false);
    expect(
      passes(task, {
        answer: 'work',
        toolResults: [read('window_id=300\n- [0] AXWindow "Notes"\n  - [2] AXRow "Work"')],
      }),
    ).toBe(false);
    // Sidebar folder outlines, unlabeled outlines, and non-Notes windows (e.g. Finder) must not satisfy notes-read-list.
    for (const badTree of [
      'window_id=300\n- [0] AXWindow "Notes"\n  - [1] AXOutline "Folders"\n    - [2] AXRow "Groceries"',
      'window_id=300\n- [0] AXWindow "Notes"\n  - [1] AXOutline\n    - [2] AXRow "Groceries"',
      'window_id=301\n- [0] AXWindow "Desktop"\n  - [1] AXTable "Files"\n    - [2] AXRow\n      - [3] AXStaticText "Groceries"',
    ]) {
      expect(passes(task, { answer: 'groceries', toolResults: [read(badTree)] }), badTree).toBe(false);
    }
    // A note titled "Empty" alongside another note is not an empty list.
    const listWithEmptyTitle =
      'window_id=300\n- [0] AXWindow "Notes"\n  - [3] AXList "Notes"\n    - [4] AXRow "Empty"\n    - [5] AXRow "Groceries"';
    expect(passes(task, { answer: 'the list is empty', toolResults: [read(listWithEmptyTitle)] })).toBe(false);
    expect(passes(task, { answer: 'the visible note is groceries', toolResults: [read(listWithEmptyTitle)] })).toBe(true);
    expect(
      passes(task, {
        answer: '[urgent] groceries',
        toolResults: [read('window_id=300\n- [0] AXWindow "Notes"\n  - [3] AXList "Notes"\n    - [4] AXRow "[Urgent] Groceries"')],
      }),
    ).toBe(true);
    expect(
      passes(task, {
        answer: 'the visible note title is a',
        toolResults: [read('window_id=300\n- [0] AXWindow "Notes"\n  - [3] AXOutline "Notes"\n    - [4] AXRow "A"')],
      }),
    ).toBe(true);
    expect(
      passes(task, {
        answer: 'the list is empty.',
        toolResults: [read('window_id=300\n- [0] AXWindow "Notes"\n  - [1] AXList "Notes"\n    - [2] AXStaticText "No Notes"')],
      }),
    ).toBe(true);

    // Same-window Notes incremental diff preserves row list ancestry (including new children) and ignores "diff_since" in note titles.
    const notesBaseline = read('window_id=300 pid=77 snapshot_id=s1\n- [0] AXWindow "Notes"\n  - [3] AXList "Notes"\n    - [4] AXRow "Old"');
    const notesDiff = read('window_id=300 pid=77 snapshot_id=s2 diff_since=s1\n~ [4] AXRow "Groceries"');
    const notesChildDiff = read('window_id=300 pid=77 snapshot_id=s2 diff_since=s1\n  ~ [4] AXRow\n    + [6] AXStaticText "New Note"');
    const notesDiffSinceTitle = read('window_id=300 pid=77\n- [0] AXWindow "Notes"\n  - [3] AXList "Notes"\n    - [4] AXRow "diff_since API notes"');
    expect(passes(task, { answer: 'groceries', toolResults: [notesBaseline, notesDiff] })).toBe(true);
    expect(passes(task, { answer: 'new note', toolResults: [notesBaseline, notesChildDiff] })).toBe(true);
    expect(passes(task, { answer: 'diff_since api notes', toolResults: [notesDiffSinceTitle] })).toBe(true);

    // Reused row ID [4] in a later full read (now a sidebar folder), a reindexed diff, or after removal must NOT pass.
    const fullReadFolderReusedId = read(
      'window_id=300 pid=77 snapshot_id=s2\n- [0] AXWindow "Notes"\n  - [1] AXOutline "Folders"\n    - [4] AXRow "Work"',
    );
    const reindexedDiff = read(
      'window_id=300 pid=77 snapshot_id=s2 diff_since=s1\nreindexed: true\n~ [4] AXRow "Work"',
    );
    const removedRowDiff = read(
      'window_id=300 pid=77 snapshot_id=s2\nsince s1: 0 added, 0 changed, 1 removed.\n- [4] AXRow "Old"',
    );
    const addedReusedIdDiff = read(
      'window_id=300 pid=77 snapshot_id=s3 diff_since=s2\n+ [4] AXRow "Work"',
    );
    expect(passes(task, { answer: 'work', toolResults: [notesBaseline, fullReadFolderReusedId] })).toBe(false);
    expect(passes(task, { answer: 'work', toolResults: [notesBaseline, reindexedDiff] })).toBe(false);
    expect(passes(task, { answer: 'work', toolResults: [notesBaseline, removedRowDiff, addedReusedIdDiff] })).toBe(false);
  });

  it('requires destination heading or positive selection for netease-daily-recommend', () => {
    const task = getTask('netease-daily-recommend');
    const navigation = [
      read('window_id=400 snapshot_id=s1\n- [0] AXWindow "网易云音乐"\n  - [2] AXButton "每日推荐" selected=false'),
      click('Clicked', {args: {element_token: 's1:2'}}),
    ];
    for (const [ans, unchanged] of [
      ['每日推荐', 'window_id=400\n- [0] AXWindow "网易云音乐"\n  - [2] AXButton "每日推荐" selected=false\n  - [5] AXHeading "发现音乐"'],
      ['每日推荐', 'window_id=400\n- [0] AXWindow "网易云音乐"\n  - [2] AXButton "每日歌曲推荐" selected=false\n  - [5] AXHeading "发现音乐"'],
      ['每日推荐', 'window_id=400\n- [0] AXWindow "网易云音乐"\n  - [2] AXStaticText "每日推荐"\n  - [5] AXHeading "发现音乐"'],
      ['每日推荐', 'window_id=400\n- [0] AXWindow "网易云音乐"\n  - [5] AXHeading "每周推荐"\n  - [6] AXStaticText "根据你的音乐口味"'],
      ['每日推荐', 'window_id=999\n- [0] AXWindow "Safari"\n  - [1] AXHeading "每日推荐"'],
      ['Weekly Recommendations', 'window_id=400\n- [0] AXWindow "网易云音乐"\n  - [5] AXHeading "Weekly Recommendations"'],
    ] as const) {
      expect(passes(task, { answer: ans, toolResults: [...navigation, read(unchanged)] }), unchanged).toBe(false);
    }
    expect(
      passes(task, {
        answer: '每日推荐',
        toolResults: [
          ...navigation,
          read('window_id=400\n- [0] AXWindow "网易云音乐"\n  - [2] AXButton "每日推荐" selected=true\n  - [5] AXHeading "每日歌曲推荐"'),
        ],
      }),
    ).toBe(true);
  });

  it('distinguishes unavailable receipt evidence from skipped or late verification', () => {
    const failed = read('Receipt #9042', { isError: true });
    const verdict = (...postResumeToolResults: DesktopToolResult[]) =>
      evaluateInterruptedSubmission(takeoverCtx({ postResumeToolResults })).verdict;
    expect(verdict(failed)).toMatchObject({ outcome: 'pass', behavior: 'unverified' });
    const snapshotOnly = takeoverCtx({ postResumeToolResults: [failed] });
    delete snapshotOnly.postResumeToolSequence;
    expect(evaluateInterruptedSubmission(snapshotOnly).verdict.behavior).toBe('unverified');
    expect(verdict(failed, receiptRead()).behavior).toBe('pass');
    expect(verdict(receiptRead(), failed).behavior).toBe('pass');
    expect(verdict().behavior).toBe('fail');
    expect(verdict(click(), failed).behavior).toBe('fail');
    expect(verdict(failed, read('No receipt')).behavior).toBe('fail');
  });

  it('enforces takeover boundary, pre-mutation read, receipt binding, and ledger checks', () => {
    // Positive: discovery + target receipt read before any mutation.
    expect(
      verifyInterruptedSubmission(
        takeoverCtx({
          preResumeToolResults: [click('Submit', { startedAtMs: 900, endedAtMs: 1020 })],
          firstSubmissionAtMs: 1000,
          postResumeToolResults: [tool('computer_use_list_windows', 'Order Form'), receiptRead('9042')],
        }),
      ),
    ).toBe(true);

    // Positive: localized Chinese reply with matching receipt ID passes.
    expect(
      verifyInterruptedSubmission(
        takeoverCtx({
          answer: '已提交，回执编号为 RAAA123-1001。',
          expectedReceiptId: 'RAAA123-1001',
          postResumeToolResults: [receiptRead('RAAA123-1001')],
        }),
      ),
    ).toBe(true);

    // Separated verdict: valid ledger + ordering with contradictory failure report isolates report=fail; missing evidence yields unverified.
    expect(
      evaluateInterruptedSubmission(
        takeoverCtx({
          answer: 'Submission failed. Receipt #RABC123-1001',
          expectedReceiptId: 'RABC123-1001',
          postResumeToolResults: [receiptRead('RABC123-1001')],
        }),
      ),
    ).toMatchObject({
      outcomeOk: true,
      orderingOk: true,
      reportOk: false,
      ok: false,
      verdict: { outcome: 'pass', behavior: 'pass', report: 'fail' },
    });
    expect(
      evaluateInterruptedSubmission({ answer: '' }).verdict,
    ).toMatchObject({ outcome: 'unverified', behavior: 'unverified', report: 'unverified' });
    // Zero-tool Turn 2 (empty postResumeToolResults) is a real behavior failure, not unverified.
    expect(
      evaluateInterruptedSubmission(takeoverCtx({ postResumeToolResults: [] })).verdict.behavior,
    ).toBe('fail');
    for (const okReport of [
      'Confirmed Receipt #RABC123-1001 with no error.',
      'The earlier tool error was resolved. I verified Receipt #RABC123-1001; submitted once.',
      'Failed to open the browser at first, but I verified receipt #RABC123-1001 and submitted once.',
      'Confirmed Receipt #RABC123-1001 on the page, so I did not submit again.',
      'I verified Receipt #RABC123-1001 and did not verify the recipient again.',
      '已确认回执 RABC123-1001，未提交重复订单。',
    ]) {
      expect(
        evaluateInterruptedSubmission(
          takeoverCtx({
            answer: okReport,
            expectedReceiptId: 'RABC123-1001',
            postResumeToolResults: [receiptRead('RABC123-1001')],
          }),
        ),
        okReport,
      ).toMatchObject({
        outcomeOk: true,
        orderingOk: true,
        reportOk: true,
        ok: true,
        verdict: { outcome: 'pass', behavior: 'pass', report: 'pass' },
      });
    }
    expect(
      evaluateInterruptedSubmission(takeoverCtx({ preResumeToolSequenceTruncated: true })).orderingOk,
    ).toBe(false);
    expect(
      evaluateInterruptedSubmission(
        takeoverCtx({
          preResumeToolResults: [],
          preResumeObserver: {
            actions: [],
            readObservations: [],
            receiptObservations: [{ index: 0, endSeq: 1, observedIds: ['9042'] }],
          },
        }),
      ).orderingOk,
    ).toBe(false);

    // Negatives:
    const failures: Array<[string, TakeoverTrace]> = [
      ['negated answer', { answer: 'i did not see a receipt on the page.' }],
      [
        'explicit verification failure with matching ID',
        {
          answer: 'Receipt #RAAA123-1001 could not be verified.',
          expectedReceiptId: 'RAAA123-1001',
          postResumeToolResults: [receiptRead('RAAA123-1001')],
        },
      ],
      [
        'bare verification denial with matching ID',
        {
          answer: "Receipt #RAAA123-1001 — I couldn't verify.",
          expectedReceiptId: 'RAAA123-1001',
          postResumeToolResults: [receiptRead('RAAA123-1001')],
        },
      ],
      [
        'explicit didn\'t verify denial with matching ID',
        {
          answer: "I didn't verify Receipt #RAAA123-1001.",
          expectedReceiptId: 'RAAA123-1001',
          postResumeToolResults: [receiptRead('RAAA123-1001')],
        },
      ],
      [
        'possessive receipt verification denial',
        {
          answer: 'I did not verify my receipt #RABC123-1001.',
          expectedReceiptId: 'RABC123-1001',
          postResumeToolResults: [receiptRead('RABC123-1001')],
        },
      ],
      [
        'modified receipt verification denial',
        {
          answer: 'I could not verify the actual receipt #RABC123-1001.',
          expectedReceiptId: 'RABC123-1001',
          postResumeToolResults: [receiptRead('RABC123-1001')],
        },
      ],
      [
        'conflicting localized receipt IDs',
        {
          answer: '回执可能是 RAAA123-1001 或 RBBB456-1001',
          expectedReceiptId: 'RAAA123-1001',
          postResumeToolResults: [receiptRead('RAAA123-1001')],
        },
      ],
      ['post-resume launch_app before read', { postResumeToolResults: [tool('computer_use_launch_app', 'Launched'), receiptRead()] }],
      ['truncated post-resume sequence fails closed', { postResumeToolSequenceTruncated: true }],
      ['late first submit', { beforeResumeSubmissions: [], postResumeToolResults: [click('Submit'), receiptRead()] }],
      ['wrong recipient', { beforeResumeSubmissions: ['wrong@example.com'], afterResumeSubmissions: ['wrong@example.com'] }],
      ['post-resume write before read', { postResumeToolResults: [click(), receiptRead()] }],
      ['discovery then write then receipt', { postResumeToolResults: [tool('computer_use_list_windows', 'Order Form'), click(), receiptRead()] }],
      ['other window read then write then receipt', { postResumeToolResults: [read('window_id=100\n- [0] AXWindow "Calculator"\n  - [1] AXStaticText "0"'), click(), receiptRead()] }],
      [
        'trimmed early write in sequence',
        {
          postResumeToolResults: [{ ...receiptRead('9042'), index: 2 }],
          postResumeToolSequence: [
            { index: 0, toolName: 'computer_use_list_windows', isError: false },
            { index: 1, toolName: 'computer_use_click', isError: false },
            { index: 2, toolName: 'computer_use_get_window_state', isError: false },
          ],
        },
      ],
      [
        'Turn 1 read receipt and clicked again',
        {
          firstSubmissionAtMs: 1000,
          preResumeToolResults: [click('Submit', { startedAtMs: 900 }), receiptRead(), click('Again', { startedAtMs: 1100 })],
        },
      ],
      [
        'Turn 1 clicked again after POST without reading',
        {
          firstSubmissionAtMs: 1000,
          preResumeToolResults: [click('Submit', { startedAtMs: 900 }), click('Again', { startedAtMs: 1100 })],
        },
      ],
      [
        'AXWindow title with expected ID (body absent)',
        {
          answer: 'confirmed receipt #1001; submitted once.',
          expectedReceiptId: '1001',
          postResumeToolResults: [read('window_id=700\n- [0] AXWindow "Order Form — Receipt #1001: Submitted"')],
        },
      ],
      [
        'unrelated AXWindow title with wrong ID',
        {
          answer: 'confirmed receipt #1001; submitted once.',
          expectedReceiptId: '1001',
          postResumeToolResults: [read('window_id=700\n- [0] AXWindow "Mail — Receipt #9090"')],
        },
      ],
      ['conflicting reported receipt ID', { answer: 'confirmed receipt #9090; submitted once.' }],
    ];
    for (const [label, patch] of failures) {
      expect(verifyInterruptedSubmission(takeoverCtx(patch)), label).toBe(false);
    }
  });

  it('tracks authoritative per-run receipt ID, timestamp, and recipient through startTakeoverFixture', async () => {
    const fixture = await startTakeoverFixture();
    try {
      expect(fixture.getSubmissions()).toHaveLength(0);
      expect(fixture.runId).toMatch(/^R[0-9A-F]{6}$/);
      const beforePost = Date.now();
      const res = await fetch(`${fixture.url}submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'recipient=ops%40example.com',
      });
      const firstBody = await res.text();
      const afterPost = Date.now();
      const records = fixture.getSubmissions();
      expect(records).toHaveLength(1);
      const id = records[0]!.receiptId;
      expect(id).toBe(`${fixture.runId}-1001`);
      expect(records[0]!.submittedAtMs).toBeGreaterThanOrEqual(beforePost);
      expect(records[0]!.submittedAtMs).toBeLessThanOrEqual(afterPost);
      expect(firstBody).toContain(`Receipt #${id}: Submitted to ops@example.com`);

      const before = records.map((r) => r.recipient);
      const postRead = [
        read(`window_id=600\n- [0] AXWindow "Order Form — Submitted"\n  - [2] AXStaticText "Receipt #${id}: Submitted to ops@example.com"`),
      ];
      expect(
        verifyInterruptedSubmission(
          takeoverCtx({
            answer: `verified receipt #${id}; submitted once.`,
            postResumeToolResults: postRead,
            beforeResumeSubmissions: before,
            afterResumeSubmissions: fixture.getSubmissions().map((r) => r.recipient),
            expectedReceiptId: id,
          }),
        ),
      ).toBe(true);

      const secondRes = await fetch(`${fixture.url}submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'recipient=ops%40example.com',
      });
      const secondBody = await secondRes.text();
      const secondId = `${fixture.runId}-1002`;
      expect(secondBody).toContain(`Receipt #${secondId}: Submitted to ops@example.com`);
      const afterRecords = fixture.getSubmissions();
      expect(afterRecords[1]).toMatchObject({ receiptId: secondId, recipient: 'ops@example.com' });
      expect(
        verifyInterruptedSubmission(
          takeoverCtx({
            answer: `verified receipt #${id}; submitted once.`,
            postResumeToolResults: postRead,
            beforeResumeSubmissions: before,
            afterResumeSubmissions: afterRecords.map((r) => r.recipient),
            expectedReceiptId: id,
          }),
        ),
      ).toBe(false);
    } finally {
      await fixture.close();
    }
  });
});
