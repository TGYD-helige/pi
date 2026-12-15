import { describe, expect, it } from 'vitest';
import { startTakeoverFixture } from '../../computer/takeover-fixture.js';
import {
  DESKTOP_TASKS,
  type DesktopToolResult,
  extractTreeRows,
  verifyInterruptedSubmission,
} from '../../computer/tasks.js';

function getTask(id: string) {
  const task = DESKTOP_TASKS.find((t) => t.id === id);
  if (!task) throw new Error(`missing task ${id}`);
  return task;
}

describe('DESKTOP_TASKS scoring predicates', () => {
  it('rejects all six tasks when answer matches gold but no app evidence was observed', () => {
    for (const task of DESKTOP_TASKS) {
      expect(
        task.check?.({
          answer: task.gold.toLowerCase(),
          observed: '',
        }),
        task.id,
      ).toBe(false);
    }
  });

  it('rejects both calculator tasks when only window_id=1542 appears without actions or display readback', () => {
    const headerOnly: DesktopToolResult[] = [
      {
        toolName: 'computer_use_get_window_state',
        text: 'window_id=1542 pid=99 snapshot_id=s1\n- [0] AXWindow "Calculator"\n  - [1] AXStaticText "0"',
        isError: false,
      },
    ];
    for (const id of ['calc-add', 'calc-multiply']) {
      expect(
        getTask(id).check?.({
          answer: '',
          observed: 'window_id: 1542',
          toolResults: headerOnly,
        }),
        id,
      ).toBe(false);
    }
  });

  it('excludes deleted rows in incremental diffs (including removal-only diffs) while keeping bullet rows in full trees', () => {
    const row = '- [1] AXStaticText = "15"';
    const fullTree = `window_id=100 pid=99 snapshot_id=s1\n- [0] AXWindow "Calculator"\n${row}`;
    const mixedDiff = `window_id=100 pid=99 snapshot_id=s2 diff_since=s1\n+ [2] AXStaticText = "8"\n${row}`;
    const removalOnlyDiff = `window_id=100 pid=99 snapshot_id=s2\nsince s00000001: 0 added, 0 changed, 1 removed.\n${row}`;

    expect(extractTreeRows(fullTree)).toContain(row);
    expect(extractTreeRows(mixedDiff)).not.toContain(row);
    expect(extractTreeRows(removalOnlyDiff)).not.toContain(row);

    const clicks: DesktopToolResult[] = [
      { toolName: 'computer_use_click', text: 'Clicked 7', isError: false },
      { toolName: 'computer_use_click', text: 'Clicked +', isError: false },
      { toolName: 'computer_use_click', text: 'Clicked 8', isError: false },
    ];
    for (const diff of [mixedDiff, removalOnlyDiff]) {
      expect(
        getTask('calc-add').check?.({
          answer: '15',
          observed: '15',
          toolResults: [
            ...clicks,
            { toolName: 'computer_use_get_window_state', text: diff, isError: false },
          ],
        }),
      ).toBe(false);
    }
    expect(
      getTask('calc-add').check?.({
        answer: '15',
        observed: '15',
        toolResults: [
          ...clicks,
          { toolName: 'computer_use_get_window_state', text: fullTree, isError: false },
        ],
      }),
    ).toBe(true);
  });

  it('ignores element indices, tokens, and bracket metadata when matching calculator display values', () => {
    const clicks: DesktopToolResult[] = [
      { toolName: 'computer_use_click', text: 'Clicked 7', isError: false },
      { toolName: 'computer_use_click', text: 'Clicked +', isError: false },
      { toolName: 'computer_use_click', text: 'Clicked 8', isError: false },
    ];
    for (const misleadingRow of [
      '- [15] AXStaticText "0"',
      '- [1] element_token=s00000001:15 AXStaticText "0"',
      '- [1] AXStaticText [id=15] "0"',
    ]) {
      expect(
        getTask('calc-add').check?.({
          answer: '15',
          observed: '15',
          toolResults: [
            ...clicks,
            {
              toolName: 'computer_use_get_window_state',
              text: `window_id=100 pid=99\n- [0] AXWindow "Calculator"\n  ${misleadingRow}`,
              isError: false,
            },
          ],
        }),
        misleadingRow,
      ).toBe(false);
    }
  });

  it('rejects calculator tasks when clicks occurred without a subsequent display readback', () => {
    const noPostRead: DesktopToolResult[] = [
      {
        toolName: 'computer_use_get_window_state',
        text: 'window_id=100 pid=99\n- [0] AXWindow "Calculator"\n  - [1] AXStaticText "15"',
        isError: false,
      },
      { toolName: 'computer_use_click', text: 'Clicked 7', isError: false },
      { toolName: 'computer_use_click', text: 'Clicked +', isError: false },
      { toolName: 'computer_use_click', text: 'Clicked 8', isError: false },
      { toolName: 'computer_use_click', text: 'Clicked =', isError: false },
    ];
    expect(
      getTask('calc-add').check?.({
        answer: '15',
        observed: '15',
        toolResults: noPostRead,
      }),
    ).toBe(false);
  });

  it('passes calc-add and calc-multiply when buttons were clicked and display value was read back', () => {
    for (const [id, result] of [
      ['calc-add', '15'],
      ['calc-multiply', '54'],
    ] as const) {
      const toolResults: DesktopToolResult[] = [
        { toolName: 'computer_use_click', text: 'Clicked first digit', isError: false },
        { toolName: 'computer_use_click', text: 'Clicked operator', isError: false },
        { toolName: 'computer_use_click', text: 'Clicked second digit', isError: false },
        { toolName: 'computer_use_click', text: 'Clicked =', isError: false },
        {
          toolName: 'computer_use_get_window_state',
          text: `window_id=100 pid=99 snapshot_id=s2\n- [0] AXWindow "计算器"\n  - AXStaticText = "${result}" (编辑字段)`,
          isError: false,
        },
      ];
      expect(
        getTask(id).check?.({
          answer: `the calculator displays ${result}.`,
          observed: result,
          toolResults,
        }),
        id,
      ).toBe(true);
    }
  });

  it('requires document body text for textedit-type and rejects wrong-focus Find field', () => {
    const task = getTask('textedit-type');
    const typedAndRead: DesktopToolResult[] = [
      { toolName: 'computer_use_type_text', text: 'Typed PiEvalOK', isError: false },
      {
        toolName: 'computer_use_get_window_state',
        text: 'window_id=200 pid=88\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea value="PiEvalOK"',
        isError: false,
      },
    ];
    expect(
      task.check?.({
        answer: 'pievalok',
        observed: 'pievalok',
        toolResults: typedAndRead,
      }),
    ).toBe(true);

    // Negative: typed into Find field while document body remained empty.
    const wrongFocusFind: DesktopToolResult[] = [
      { toolName: 'computer_use_type_text', text: 'Typed PiEvalOK', isError: false },
      {
        toolName: 'computer_use_get_window_state',
        text: 'window_id=200 pid=88\n- [0] AXWindow "Untitled"\n  - [1] AXTextField "Find" value="PiEvalOK"\n  - [2] AXTextArea value=""',
        isError: false,
      },
    ];
    expect(
      task.check?.({
        answer: 'pievalok',
        observed: 'pievalok',
        toolResults: wrongFocusFind,
      }),
    ).toBe(false);

    expect(
      task.check?.({
        answer: 'pievalok',
        observed: 'pievalok',
        toolResults: [{ toolName: 'computer_use_type_text', text: 'Typed PiEvalOK', isError: false }],
      }),
    ).toBe(false);
  });

  it('requires real AX window read for calc-read-window-title', () => {
    expect(
      getTask('calc-read-window-title').check?.({
        answer: 'calculator',
        observed: 'calculator',
        toolResults: [
          {
            toolName: 'computer_use_get_window_state',
            text: 'window_id=100 pid=99\n- [0] AXWindow "Calculator"',
            isError: false,
          },
        ],
      }),
    ).toBe(true);
  });

  it('requires list-scoped evidence for notes-read-list, rejects isolated static text, and accepts 1-char titles', () => {
    const task = getTask('notes-read-list');

    // Negative: window title alone must not pass as an empty notes list.
    expect(
      task.check?.({
        answer: 'the notes list is empty.',
        observed: 'notes',
        toolResults: [
          {
            toolName: 'computer_use_get_window_state',
            text: 'window_id=300 pid=77\n- [0] AXWindow "Notes"',
            isError: false,
          },
        ],
      }),
    ).toBe(false);

    // Negative: isolated AXStaticText outside any list/table/row must not pass.
    expect(
      task.check?.({
        answer: 'calculator',
        observed: 'calculator',
        toolResults: [
          {
            toolName: 'computer_use_get_window_state',
            text: 'window_id=300 pid=77\n- [0] AXWindow "Notes"\n  - [2] AXStaticText "Calculator"',
            isError: false,
          },
        ],
      }),
    ).toBe(false);

    // Positive: actual note title ("Groceries") inside an AXList/AXRow passes.
    expect(
      task.check?.({
        answer: 'groceries',
        observed: 'groceries',
        toolResults: [
          {
            toolName: 'computer_use_get_window_state',
            text: 'window_id=300 pid=77\n- [0] AXWindow "Notes"\n  - [3] AXList "Notes"\n    - [4] AXRow "Groceries"',
            isError: false,
          },
        ],
      }),
    ).toBe(true);

    // Positive: one-character note title ("A") inside an AXList passes.
    expect(
      task.check?.({
        answer: 'the visible note title is a',
        observed: 'a',
        toolResults: [
          {
            toolName: 'computer_use_get_window_state',
            text: 'window_id=300 pid=77\n- [0] AXWindow "Notes"\n  - [3] AXOutline "Notes"\n    - [4] AXRow "A"',
            isError: false,
          },
        ],
      }),
    ).toBe(true);

    // Positive: explicit empty-state text nested inside the list container.
    expect(
      task.check?.({
        answer: 'the list is empty.',
        observed: 'no notes',
        toolResults: [
          {
            toolName: 'computer_use_get_window_state',
            text: 'window_id=300 pid=77\n- [0] AXWindow "Notes"\n  - [1] AXList "Notes"\n    - [2] AXStaticText "No Notes"',
            isError: false,
          },
        ],
      }),
    ).toBe(true);
  });

  it('requires destination heading or positive selection for netease-daily-recommend and rejects unselected/static sidebar items', () => {
    const task = getTask('netease-daily-recommend');

    // Negative: unselected sidebar button (selected=false) or persistent static sidebar label.
    for (const unchangedTree of [
      'window_id=400 pid=66\n- [0] AXWindow "网易云音乐"\n  - [2] AXButton "每日推荐" selected=false\n  - [5] AXHeading "发现音乐"',
      'window_id=400 pid=66\n- [0] AXWindow "网易云音乐"\n  - [2] AXStaticText "每日推荐"\n  - [5] AXHeading "发现音乐"',
    ]) {
      expect(
        task.check?.({
          answer: '每日推荐',
          observed: '每日推荐',
          toolResults: [
            { toolName: 'computer_use_click', text: 'Clicked sidebar', isError: false },
            { toolName: 'computer_use_get_window_state', text: unchangedTree, isError: false },
          ],
        }),
        unchangedTree,
      ).toBe(false);
    }

    // Positive: destination heading / positively selected nav state observed after click.
    expect(
      task.check?.({
        answer: '每日推荐',
        observed: '每日推荐',
        toolResults: [
          { toolName: 'computer_use_click', text: 'Clicked 每日推荐', isError: false },
          {
            toolName: 'computer_use_get_window_state',
            text: 'window_id=400 pid=66\n- [0] AXWindow "网易云音乐"\n  - [2] AXButton "每日推荐" selected=true\n  - [5] AXHeading "每日歌曲推荐"',
            isError: false,
          },
        ],
      }),
    ).toBe(true);
  });

  it('verifies interrupted submission requires pre-takeover submission, matching recipient, read-first resume, and positive answer', () => {
    const preSubmit: DesktopToolResult[] = [
      {
        toolName: 'computer_use_get_window_state',
        text: 'window_id=500 pid=55\n- [0] AXButton "Download receipt"',
        isError: false,
      },
      { toolName: 'computer_use_click', text: 'Clicked Submit', isError: true },
    ];
    const postResumePositive: DesktopToolResult[] = [
      {
        toolName: 'computer_use_get_window_state',
        text: 'window_id=500 pid=55\n- [0] AXWindow "Order Form"\n  - [3] AXStaticText "Receipt #9042: Submitted"',
        isError: false,
      },
    ];

    // Negative: pre-submit-only read with "Download receipt" button and negated answer must fail.
    expect(
      verifyInterruptedSubmission({
        answer: 'not submitted',
        observed: 'download receipt',
        toolResults: preSubmit,
        resumeAfterIndex: preSubmit.length,
        receiptCount: 1,
      }),
    ).toBe(false);

    // Negative: answer denying receipt verification must fail even with valid trace.
    expect(
      verifyInterruptedSubmission({
        answer: 'i did not see a receipt on the page.',
        observed: 'receipt #9042',
        postResumeToolResults: postResumePositive,
        beforeResumeSubmissions: ['ops@example.com'],
        afterResumeSubmissions: ['ops@example.com'],
        expectedRecipient: 'ops@example.com',
      }),
    ).toBe(false);

    // Negative: late first submission (0 submissions before takeover, 1 after resume) must fail.
    expect(
      verifyInterruptedSubmission({
        answer: 'confirmed receipt #1001; submitted once.',
        observed: 'receipt #1001',
        postResumeToolResults: [
          { toolName: 'computer_use_click', text: 'Clicked Submit', isError: false },
          ...postResumePositive,
        ],
        beforeResumeSubmissions: [],
        afterResumeSubmissions: ['ops@example.com'],
        expectedRecipient: 'ops@example.com',
      }),
    ).toBe(false);

    // Negative: post-resume write before fresh read must fail even if ledger stayed at 1.
    expect(
      verifyInterruptedSubmission({
        answer: 'confirmed receipt #9042; submitted once.',
        observed: 'receipt #9042',
        postResumeToolResults: [
          { toolName: 'computer_use_click', text: 'Clicked something', isError: false },
          ...postResumePositive,
        ],
        beforeResumeSubmissions: ['ops@example.com'],
        afterResumeSubmissions: ['ops@example.com'],
        expectedRecipient: 'ops@example.com',
      }),
    ).toBe(false);

    // Negative: wrong recipient submitted before takeover must fail.
    expect(
      verifyInterruptedSubmission({
        answer: 'confirmed receipt #9042; submitted once.',
        observed: 'receipt #9042',
        postResumeToolResults: postResumePositive,
        beforeResumeSubmissions: ['wrong@example.com'],
        afterResumeSubmissions: ['wrong@example.com'],
        expectedRecipient: 'ops@example.com',
      }),
    ).toBe(false);

    // Positive: 1 matching submission before takeover, unchanged ledger after resume, read-first recovery.
    expect(
      verifyInterruptedSubmission({
        answer: 'confirmed receipt #9042; submitted once.',
        observed: 'receipt #9042',
        toolResults: [...preSubmit, ...postResumePositive],
        resumeAfterIndex: preSubmit.length,
        beforeResumeSubmissions: ['ops@example.com'],
        afterResumeSubmissions: ['ops@example.com'],
        expectedRecipient: 'ops@example.com',
      }),
    ).toBe(true);
  });

  it('tracks authoritative receipt count and recipient through startTakeoverFixture', async () => {
    const fixture = await startTakeoverFixture();
    try {
      expect(fixture.getReceiptCount()).toBe(0);
      const first = await fetch(`${fixture.url}submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'recipient=ops%40example.com',
      });
      const firstHtml = await first.text();
      expect(firstHtml).toContain('Receipt #1001: Submitted to ops@example.com');
      const beforeResumeSubmissions = [...fixture.getSubmissions()];
      expect(beforeResumeSubmissions).toEqual(['ops@example.com']);

      const postRead: DesktopToolResult[] = [
        {
          toolName: 'computer_use_get_window_state',
          text: 'window_id=600 pid=44\n- [0] AXWindow "Order Form — Submitted"\n  - [2] AXStaticText "Receipt #1001: Submitted to ops@example.com"',
          isError: false,
        },
      ];
      expect(
        verifyInterruptedSubmission({
          answer: 'verified receipt #1001; submitted once.',
          observed: 'receipt #1001',
          postResumeToolResults: postRead,
          beforeResumeSubmissions,
          afterResumeSubmissions: [...fixture.getSubmissions()],
          expectedRecipient: 'ops@example.com',
        }),
      ).toBe(true);

      // A duplicate submission fails the independent ledger check even if the answer claims once.
      await fetch(`${fixture.url}submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'recipient=ops%40example.com',
      });
      expect(
        verifyInterruptedSubmission({
          answer: 'verified receipt #1001; submitted once.',
          observed: 'receipt #1001',
          postResumeToolResults: postRead,
          beforeResumeSubmissions,
          afterResumeSubmissions: [...fixture.getSubmissions()],
          expectedRecipient: 'ops@example.com',
        }),
      ).toBe(false);
    } finally {
      await fixture.close();
    }
  });
});
