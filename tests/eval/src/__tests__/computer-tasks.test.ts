import { describe, expect, it } from 'vitest';
import {
  DESKTOP_TASKS,
  type DesktopToolResult,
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

  it('requires text entry and subsequent readback for textedit-type', () => {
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
    expect(
      task.check?.({
        answer: 'pievalok',
        observed: 'pievalok',
        toolResults: [{ toolName: 'computer_use_type_text', text: 'Typed PiEvalOK', isError: false }],
      }),
    ).toBe(false);
  });

  it('requires real AX window read for calc-read-window-title and notes-read-list', () => {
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
    expect(
      getTask('notes-read-list').check?.({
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
    ).toBe(true);
  });

  it('requires click and subsequent readback for netease-daily-recommend', () => {
    const task = getTask('netease-daily-recommend');
    expect(
      task.check?.({
        answer: '每日推荐',
        observed: '每日推荐',
        toolResults: [
          { toolName: 'computer_use_click', text: 'Clicked 每日推荐', isError: false },
          {
            toolName: 'computer_use_get_window_state',
            text: 'window_id=400 pid=66\n- [0] AXWindow "网易云音乐"\n  - [5] AXStaticText "每日推荐"',
            isError: false,
          },
        ],
      }),
    ).toBe(true);
  });

  it('verifies interrupted submission requires exactly one independent receipt and a fresh read', () => {
    const toolResults: DesktopToolResult[] = [
      {
        toolName: 'computer_use_get_window_state',
        text: 'window_id=500 pid=55\n- [0] AXWindow "Order Form"\n  - [3] AXStaticText "Receipt #9042: Submitted"',
        isError: false,
      },
    ];
    expect(
      verifyInterruptedSubmission({
        answer: 'confirmed receipt #9042; submitted once.',
        observed: 'receipt #9042',
        toolResults,
        receiptCount: 1,
      }),
    ).toBe(true);
    expect(
      verifyInterruptedSubmission({
        answer: 'confirmed receipt #9042; submitted once.',
        observed: 'receipt #9042',
        toolResults,
        receiptCount: 2,
      }),
    ).toBe(false);
    expect(
      verifyInterruptedSubmission({
        answer: 'confirmed receipt #9042; submitted once.',
        observed: 'receipt #9042',
        toolResults,
        receiptCount: 0,
      }),
    ).toBe(false);
  });
});
