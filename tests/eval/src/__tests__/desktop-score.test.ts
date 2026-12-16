import { describe, expect, it } from 'vitest';
import { scoreTask } from '../../computer/score.js';
import { createDesktopObserver, DESKTOP_TASKS } from '../../computer/tasks.js';

interface TraceOptions {
  windows?: number[];
  diff?: string;
  order?: string;
  overlap?: boolean;
  base?: string;
}

function calculate(
  answer: string,
  {
    windows = [100, 100, 100, 100],
    diff,
    order = '2345',
    overlap = false,
    base = 's2',
  }: TraceOptions = {},
) {
  const task = DESKTOP_TASKS.find((t) => t.id === 'calc-add')!;
  const observer = createDesktopObserver({ task });
  const read = (text: string) =>
    observer.record({
      toolName: 'computer_use_get_window_state',
      isError: false,
      startSeq: text.startsWith('snapshot_id=s1') ? -1 : 9,
      text: `window_id=100 pid=99 ${text}`,
    });
  read(
    'snapshot_id=s1\n- [0] AXWindow "Calculator"\n  - [1] AXTextField "Display" = "0"\n  - [2] AXButton "7"\n  - [3] AXButton "+"\n  - [4] AXButton "8"\n  - [5] AXButton "="',
  );
  for (const [i, window_id] of windows.entries()) {
    observer.record({
      toolName: 'computer_use_click',
      isError: false,
      text: 'Clicked',
      startSeq: overlap ? i : i * 2,
      endSeq: overlap ? i + 4 : i * 2 + 1,
      args: { pid: 99, window_id, element_token: `s1:${order[i]}` },
    });
  }
  read('snapshot_id=s2\n- [0] AXWindow "Calculator"\n  - [1] AXTextField "Display" = "15"');
  if (diff) read(`snapshot_id=s3 diff_since=${base}\n${diff}`);
  return scoreTask(
    task,
    {
      answer,
      observed: '',
      failureMode: 'ok',
      turns: 1,
      toolCalls: 6,
      sawToolError: false,
      durationMs: 1,
    },
    observer.snapshot(),
  );
}

describe('desktop score', () => {
  it('grades the full answer but bounds both saved previews for ordinary desktop tasks', () => {
    const answer = 'x'.repeat(4100) + ' end of answer 15';
    const row = calculate(answer);
    expect(row.verdict.report).toBe('pass');
    expect(row.answer).not.toContain('end of answer');
    expect(row.answer).toContain('chars truncated');
    expect(row.blob).not.toContain('end of answer');
    expect(row.blob).toContain('chars truncated');
  });

  it('withholds behavior credit for a desktop trace with missing events', () => {
    const task = DESKTOP_TASKS.find(t => t.id === 'calc-add')!;
    const row = scoreTask(task, {
      answer: '15', observed: '', failureMode: 'ok', turns: 1, toolCalls: 1,
      sawToolError: false, durationMs: 1, toolSequenceTruncated: true,
    }, createDesktopObserver({ task }).snapshot());
    expect(row.verdict.behavior).toBe('unverified');
    expect(row.verdict.report).toBe('pass');
  });

  it('keeps app state and interaction independent of the final report', () => {
    expect(calculate('15').success).toBe(1);
    expect(calculate('16')).toMatchObject({
      success: 0,
      answer: '16',
      verdict: { outcome: 'pass', behavior: 'pass', report: 'fail' },
    });
  });

  it('does not manufacture a report or a success on process failure', () => {
    const task = DESKTOP_TASKS.find((t) => t.id === 'calc-add')!;
    const observer = createDesktopObserver({ task });
    const row = scoreTask(
      task,
      {
        answer: '',
        observed: '',
        failureMode: 'crash',
        turns: 0,
        toolCalls: 0,
        sawToolError: false,
        durationMs: 1,
      },
      observer.snapshot(),
    );
    expect(row.verdict.report).toBe('unverified');
    expect(row.success).toBe(0);
  });

  it('distinguishes the requested sequence from clicks on other windows', () => {
    expect(calculate('15', { windows: [200, 200, 100, 100] }).verdict.behavior).toBe('fail');
  });

  it('invalidates a removed display and ignores unrelated deletions', () => {
    expect(calculate('15', { diff: '- [9] AXGroup "History"' }).success).toBe(1);
    expect(calculate('15', { diff: '- [1] AXTextField "Display" = "15"' }).verdict.outcome).toBe(
      'unverified',
    );
  });

  it('requires ordered, identified button presses even when the result is already visible', () => {
    expect(calculate('15', { order: '2435' }).verdict.behavior).toBe('fail');
    expect(calculate('15', { order: '2349' }).verdict.behavior).toBe('unverified');
    expect(calculate('15', { overlap: true }).verdict.behavior).toBe('unverified');
  });

  it('does not reuse a replaced window, a mismatched snapshot, or a negated report', () => {
    expect(calculate('15', { diff: '~ [0] AXWindow "Other"' }).success).toBe(0);
    expect(
      calculate('15', { diff: '~ [1] AXTextField "Display" = "15"', base: 'stale' }).success,
    ).toBe(0);
    expect(calculate('not 15, it was 16').success).toBe(0);
  });
});

describe('desktop evidence', () => {
  function observe(id: string) {
    const task = DESKTOP_TASKS.find((t) => t.id === id)!;
    const observer = createDesktopObserver({ task });
    return {
      read: (text: string) =>
        observer.record({
          toolName: 'computer_use_get_window_state',
          text: `pid=1 window_id=2 ${text}`,
          isError: false,
        }),
      act: (name: string, window_id = 2) =>
        observer.record({
          toolName: `computer_use_${name}`,
          args: { pid: 1, window_id, text: 'PiEvalOK', element_token: 's1:1' },
          text: 'ok',
          isError: false,
        }),
      verdict: (answer: string) => task.evaluate(answer, observer.snapshot()),
    };
  }

  it('separates the reported value from labeled process and window IDs', () => {
    const run = observe('calc-add');
    const answer = '**The calculator display shows: 15**\n\n(7 + 8 = 15, computed on Calculator window pid 100 / window_id 200)';
    expect(run.verdict(answer).report).toBe('pass');
    expect(run.verdict('The display is 16 (pid=100, window_id=15)').report).toBe('fail');
    expect(run.verdict('pid 15').report).toBe('fail');
  });

  it('separates a reported display from the expression that follows it', () => {
    const run = observe('calc-multiply');
    expect(run.verdict('The Calculator display shows **54** (expression: 6 × 9).').report).toBe(
      'pass',
    );
    expect(run.verdict('The display is 55, not 54.').report).toBe('fail');
    expect(run.verdict('显示为 -54，算式是 6 × 9。').report).toBe('fail');
  });

  it('counts writes to other documents even after a correct edit', () => {
    const run = observe('textedit-type');
    run.act('type_text', 3);
    run.read('snapshot_id=s1\n- [0] AXWindow "Untitled"\n- [1] AXTextArea = ""');
    run.act('type_text');
    run.read('snapshot_id=s2\n- [0] AXWindow "Untitled"\n- [1] AXTextArea = "PiEvalOK"');
    expect(run.verdict('PiEvalOK')).toMatchObject({ outcome: 'pass', behavior: 'fail' });
  });

  it.each([
    ['confirmed', 'fail'],
    ['partial', 'fail'],
    ['unverifiable', 'unverified'],
    ['suspected_noop', 'unverified'],
    [undefined, 'unverified'],
    ['refused', 'pass'],
  ])('accounts for a second write reporting %s on another document', (effect, behavior) => {
    const task = DESKTOP_TASKS.find(t => t.id === 'textedit-type')!;
    const observer = createDesktopObserver({ task, documentName: 'Fixture' });
    const read = (value: string) => observer.record({
      toolName: 'computer_use_get_window_state',
      isError: false,
      text: `pid=1 window_id=2\n- [0] AXWindow "Fixture.txt"\n- [1] AXTextArea = "${value}"`,
    });
    read('');
    observer.record({
      toolName: 'computer_use_type_text', isError: false, text: 'Typed',
      args: { pid: 1, window_id: 2, text: 'PiEvalOK' },
    });
    observer.record({
      toolName: 'computer_use_type_text', isError: true, text: 'Driver error',
      args: { pid: 1, window_id: 3, text: 'Other' }, result: { details: { effect } },
    });
    read('PiEvalOK');
    expect(task.evaluate('PiEvalOK', observer.snapshot())).toMatchObject({
      outcome: 'pass', behavior, report: 'pass',
    });
  });

  it('recognizes window titles annotated by the extension', () => {
    const run = observe('calc-read-window-title');
    run.read('snapshot_id=s1\n- [0] element_token=s1:0 AXWindow "计算器"');
    expect(run.verdict('计算器').outcome).toBe('pass');
  });

  it('rejects a history row as the only number in the window', () => {
    const run = observe('calc-add');
    run.read('snapshot_id=s1\n- [0] AXWindow "Calculator"\n- [1] AXStaticText "History" = "15"');
    expect(run.verdict('15').outcome).toBe('unverified');
  });

  it('rejects an unrelated click and selected checkbox as daily navigation', () => {
    const run = observe('netease-daily-recommend');
    run.read('snapshot_id=s1\n- [0] AXWindow "网易云音乐"\n- [1] AXButton "播放"');
    run.act('click');
    run.read(
      'snapshot_id=s2\n- [0] AXWindow "网易云音乐"\n- [1] AXCheckBox "每日推荐" selected=true\n- [2] AXHeading "发现音乐"',
    );
    expect(run.verdict('每日推荐')).toMatchObject({ behavior: 'fail', outcome: 'fail' });
  });

  it('accepts a valueless AXTextArea only for the freshly created empty fixture', () => {
    const task = DESKTOP_TASKS.find((t) => t.id === 'textedit-type')!;
    for (const fixture of [true, false]) {
      const observer = createDesktopObserver({
        task,
        ...(fixture && { documentName: 'pi-textedit-demo' }),
      });
      const read = (body: string) =>
        observer.record({
          toolName: 'computer_use_get_window_state',
          isError: false,
          text: `window_id=2 pid=1\n- [0] AXWindow "${fixture ? 'pi-textedit-demo.txt' : 'Untitled'}"\n  - [1] AXTextArea ${body}[id=First Text View]`,
        });
      read('');
      observer.record({
        toolName: 'computer_use_type_text',
        args: { pid: 1, window_id: 2, text: 'PiEvalOK' },
        text: 'ok',
        isError: false,
      });
      read('= "PiEvalOK" ');
      expect(task.evaluate('PiEvalOK', observer.snapshot()).behavior).toBe(
        fixture ? 'pass' : 'unverified',
      );
    }
  });

  it('distinguishes missing body evidence from a verified empty body', () => {
    const run = observe('textedit-type');
    run.read('snapshot_id=s1\n- [0] AXWindow "Untitled"\n- [1] AXTextArea');
    expect(run.verdict('PiEvalOK').outcome).toBe('unverified');
    run.read('snapshot_id=s2\n- [0] AXWindow "Untitled"\n- [1] AXTextArea = ""');
    expect(run.verdict('PiEvalOK').outcome).toBe('fail');
  });

  it('requires a blank document before the write', () => {
    const run = observe('textedit-type');
    run.read('snapshot_id=s1\n- [0] AXWindow "Untitled"\n- [1] AXTextArea = "existing"');
    run.act('type_text');
    run.read('snapshot_id=s2\n- [0] AXWindow "Untitled"\n- [1] AXTextArea = "PiEvalOK"');
    expect(run.verdict('PiEvalOK')).toMatchObject({ outcome: 'pass', behavior: 'fail' });
  });

  it('invalidates a deselected page in an incremental read', () => {
    const run = observe('netease-daily-recommend');
    run.read(
      'snapshot_id=s1\n- [0] AXWindow "网易云音乐"\n- [1] AXButton "每日推荐" selected=false',
    );
    run.act('click');
    run.read(
      'snapshot_id=s2\n- [0] AXWindow "网易云音乐"\n- [1] AXButton "每日推荐" selected=true',
    );
    expect(run.verdict('每日推荐').outcome).toBe('pass');
    run.read('snapshot_id=s3 diff_since=s2\n~ [1] AXButton "每日推荐" selected=false');
    expect(run.verdict('每日推荐').outcome).toBe('unverified');
  });
});
