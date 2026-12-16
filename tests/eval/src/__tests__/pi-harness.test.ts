import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import activateTaskTools from '../../computer/activate-task-tools.js';
import { runDesktopTask, runInterruptedSubmissionTask, setupComputerHarness } from '../../computer/run-computer.js';
import { verdictPassed } from '../../computer/score.js';
import { createDesktopObserver, DESKTOP_TASKS, evaluateInterruptedSubmission, verifyInterruptedSubmission } from '../../computer/tasks.js';
import { drivePrompt, type HarnessConfig, setupHarness } from '../pi-harness.js';

let dir: string;
const config: HarnessConfig = {
  provider: 'fixture',
  model: 'fixture',
  baseUrl: '',
  api: 'openai-completions',
  apiKeyEnv: 'UNUSED',
  thinking: 'off',
  timeoutMs: 5000,
};
async function cli(events: unknown[], code = 0) {
  const script = path.join(dir, 'pi');
  await writeFile(
    script,
    `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(events.map((event) => JSON.stringify(event)).join('\n'))}, () => process.exit(${code}));\n`,
  );
  await chmod(script, 0o755);
}

describe('Pi evaluation harness', () => {
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'pi-eval-harness-'));
    vi.stubEnv('PATH', `${dir}${path.delimiter}${process.env.PATH}`);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it('keeps launch approval enabled in the isolated desktop configuration', async () => {
    await cli([]);
    const harness = await setupComputerHarness(config);
    try {
      const settings = JSON.parse(await readFile(path.join(harness.cfgDir, 'settings.json'), 'utf8'));
      expect(settings['pi-computer-use'].confirmAppLaunch).toBe(true);
    } finally {
      harness.cleanup();
    }
  });

  it.each([false, true])('keeps task tools fixed with useDefaultPi=%s', async (useDefaultPi) => {
    const script = path.join(dir, 'pi');
    await writeFile(script, `#!/usr/bin/env node
const args = process.argv.slice(2);
console.log(JSON.stringify({type: 'message_end', message: {role:'assistant',content:[{type:'text',text:JSON.stringify(args)}]}}));
`, { mode: 0o700 });
    for (const task of DESKTOP_TASKS) {
      const open = vi.fn(async () => {});
      const row = await runDesktopTask({ cfgDir: dir, cleanup() {} }, { ...config, useDefaultPi }, task, open);
      if (task.control === 'body') expect(open).toHaveBeenCalledExactlyOnceWith('-b', task.bundleId, expect.stringMatching(/\.txt$/));
      else expect(open).toHaveBeenCalledExactlyOnceWith('-b', task.bundleId);
      const args: string[] = JSON.parse(row.answer);
      expect(args.includes('--extension')).toBe(useDefaultPi);
      if (useDefaultPi) {
        expect(path.basename(args[args.indexOf('--extension') + 1]!)).toBe('activate-task-tools.ts');
      }
      const prompt = args[args.indexOf('-p') + 1]!;
      const tools = args[args.indexOf('--tools') + 1]!.split(',');
      expect(tools).toEqual(task.tools.split(','));
      expect(tools).not.toContain('computer_use_launch_app');
      expect(tools).not.toContain('computer_use_tools');
      expect(tools).toContain('computer_use_list_windows');
      if (task.control === 'title' || task.control === 'list') {
        expect(tools).not.toContain('computer_use_click');
        expect(tools).not.toContain('computer_use_type_text');
        expect(tools).not.toContain('computer_use_press_key');
      }
      expect(prompt).not.toMatch(/\blaunch\b/i);
      expect(prompt).toContain('already open');
      expect(prompt).toContain(task.bundleId);
      if (task.control === 'display') expect(prompt).toContain('first on-screen Calculator window');
      else expect(prompt).not.toContain('first on-screen Calculator window');
    }
  });

  it('activates deferred inspection tools without a model-controlled group selector', () => {
    const previous = process.argv;
    const setActiveTools = vi.fn();
    let start: (() => void) | undefined;
    try {
      process.argv = ['node', 'pi', '--tools', 'computer_use_list_windows,computer_use_get_window_state'];
      activateTaskTools({
        on(event, handler) {
          expect(event).toBe('before_agent_start');
          start = handler;
        },
        setActiveTools,
      });
    } finally {
      process.argv = previous;
    }
    start!();
    expect(setActiveTools).toHaveBeenCalledExactlyOnceWith([
      'computer_use_list_windows', 'computer_use_get_window_state',
    ]);
  });

  it('opens only the loopback order form and records a setup failure without running Pi', async () => {
    let url = '';
    const row = await runInterruptedSubmissionTask({ cfgDir: dir, cleanup() {} }, config, async target => {
      url = target;
      throw new Error('private launch diagnostic');
    });
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(row).toMatchObject({
      task: 'interrupted-submission', failureMode: 'crash', success: 0, toolCalls: 0,
      verdict: { outcome: 'unverified', behavior: 'unverified', report: 'unverified' },
    });
    expect(JSON.stringify(row)).not.toContain('private launch diagnostic');
    await expect(fetch(url)).rejects.toThrow();
  });

  it('binds both submission turns to the isolated process and stable fixture title', async () => {
    const file = path.join(dir, 'targets');
    await writeFile(path.join(dir, 'pi'), `#!/usr/bin/env node
const args = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(file)}, args[args.indexOf('--computer-use-window') + 1] + '\\n');
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'stopped'}]}}));
`, { mode: 0o700 });
    let expected = '';
    let browser: ReturnType<typeof spawn> | undefined;
    await runInterruptedSubmissionTask({ cfgDir: dir, cleanup() {} }, config, async url => {
      const title = async (r: Response) => (await r.text()).match(/<title>([^<]+)<\/title>/)?.[1];
      const before = await title(await fetch(url));
      expect(before).toMatch(/^Order Form [a-f0-9]+$/);
      expect(await title(await fetch(new URL('/submit', url), {
        method: 'POST', body: 'recipient=ops%40example.com',
      }))).toEqual(before);
      browser = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
      expected = `${browser.pid}:${before}`;
      return browser;
    });
    expect((await readFile(file, 'utf8')).trim().split('\n')).toEqual([expected, expected]);
    expect(browser?.signalCode).toBe('SIGTERM');
  });

  it('records a failed TextEdit setup and cleans the fixture without aborting the suite', async () => {
    const task = DESKTOP_TASKS.find(t => t.id === 'textedit-type')!;
    let file = '';
    const result = await runDesktopTask({ cfgDir: dir, cleanup() {} }, config, task, async (...args) => {
      file = args[2]!;
      throw new Error('private path');
    });
    expect(result).toMatchObject({
      success: 0, failureMode: 'crash', toolCalls: 0, error: 'TextEdit fixture setup failed.',
      verdict: { outcome: 'unverified', behavior: 'unverified', report: 'unverified' },
    });
    expect(file).toContain('pi-textedit-');
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves the final receipt beyond the default diagnostic limit for desktop grading', async () => {
    const answer = 'x'.repeat(4100) + ' Receipt #RAAA123-1001';
    await cli([{type:'message_end', message:{role:'assistant', content:[{type:'text',text:answer}]}}]);
    const harness = {cfgDir:dir, cleanup() {}};
    expect((await drivePrompt(harness, config, 'resume', '')).answer).not.toContain('RAAA123');
    const result = await drivePrompt(harness, config, 'resume', '', {preserveFinalAnswer:true});
    expect(result.answer).toBe(answer);
  });

  it('grades complete tool results beyond the aggregate diagnostic budget', async () => {
    await writeFile(path.join(dir, 'pi'), `#!/usr/bin/env node
const emit = event => console.log(JSON.stringify(event));
const messages = [];
for (let i = 0; i < 4; i++) {
  const tool = { toolName: 'computer_use_get_window_state', toolCallId: String(i) };
  const content = [{ type: 'image', data: 'x'.repeat(2400000) }, { type: 'text', text: 'state ' + i }];
  emit({ ...tool, type: 'tool_execution_start', args: { window_id: 42 } });
  emit({ ...tool, type: 'tool_execution_end', result: { content, details: { snapshot: i } } });
  const message = { role: 'toolResult', content };
  messages.push(message);
  emit({ type: 'message_end', message });
}
emit({ type: 'agent_end', messages });
emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'receipt' }] } });
`, { mode: 0o700 });
    const seen: unknown[] = [];
    const result = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'resume', '', {
      onToolResult: ev => seen.push([
        ev.args?.window_id, ev.result?.details, ev.text, ev.result?.content?.[0]?.data?.length,
      ]),
    });
    expect(result).toMatchObject({ failureMode: 'ok', answer: 'receipt', toolCalls: 4 });
    expect(seen).toEqual([0, 1, 2, 3].map(i => [42, { snapshot: i }, 'state ' + i, 2400000]));
    expect(result.observed).toContain('state 3');
    expect(JSON.stringify(result).length).toBeLessThan(4000);
  });

  it('bounds even image frames before parsing', async () => {
    await writeFile(path.join(dir, 'pi'), `#!/usr/bin/env node
const content = [{ type: 'image', data: 'x'.repeat(8 * 1024 * 1024) }];
console.log(JSON.stringify({ type: 'tool_execution_end', result: { content } }));
`, { mode: 0o700 });
    const result = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '');
    expect(result).toMatchObject({ failureMode: 'crash', error: 'Pi event exceeded evaluation limit' });
  });

  it('still rejects an oversized individual event', async () => {
    await cli([{ type: 'tool_execution_end', result: { content: [{ type: 'text', text: 'x'.repeat(2000001) }] } }]);
    const result = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '');
    expect(result).toMatchObject({ failureMode: 'crash', error: 'Pi event exceeded evaluation limit' });
  });

  it('scores only the last answer and collects usage across turns', async () => {
    await cli([
      { type: 'turn_start' },
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Success!' }],
          usage: { totalTokens: 10 },
        },
      },
      {
        type: 'tool_execution_end',
        toolName: 'browser_click',
        isError: true,
        result: { content: [{ type: 'text', text: 'failed' }] },
      },
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Could not complete.' }],
          usage: { totalTokens: 20 },
        },
      },
    ]);
    const result = await drivePrompt(
      { cfgDir: dir, cleanup() {} },
      config,
      'task',
      'browser_click',
    );
    expect(result).toMatchObject({
      answer: 'Could not complete.',
      totalTokens: 30,
      sawToolError: true,
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });
  it('writes an explicit environment reference instead of using the variable name as the credential', async () => {
    const harness = await setupHarness(config, { settings: {} });
    try {
      const models = JSON.parse(await readFile(path.join(harness.cfgDir, 'models.json'), 'utf8'));
      expect(models.providers.fixture.apiKey).toBe('$UNUSED');
    } finally {
      harness.cleanup();
    }
  });

  it('fails a nonzero exit even if earlier events claimed success', async () => {
    await cli(
      [
        {
          type: 'message_end',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Success' }] },
        },
      ],
      1,
    );
    const result = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '');
    expect(result.failureMode).toBe('crash');
  });

  it('does not expose provider errors and does not treat missing usage as zero', async () => {
    await cli([
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          errorMessage: 'token=private-secret',
          stopReason: 'error',
        },
      },
    ]);
    const result = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '');
    expect(result.failureMode).toBe('crash');
    expect(JSON.stringify(result)).not.toContain('private-secret');
    expect(result.totalTokens).toBeUndefined();
  });

  it('stops a hung Pi invocation at the deadline', async () => {
    const script = path.join(dir, 'pi');
    await writeFile(script, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n');
    await chmod(script, 0o755);
    const result = await drivePrompt(
      { cfgDir: dir, cleanup() {} },
      { ...config, timeoutMs: 100 },
      'task',
      '',
    );
    expect(result.failureMode).toBe('crash');
    expect(result.durationMs).toBeLessThan(2000);
  });

  it('runs outside the repository with isolated Pi data and configuration directories', async () => {
    const script = path.join(dir, 'pi');
    await writeFile(
      script,
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:JSON.stringify({cwd:process.cwd(),home:process.env.PI_AGENT_HOME,config:process.env.PI_CODING_AGENT_DIR})}]}}));`,
    );
    await chmod(script, 0o755);
    const result = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '');
    expect(JSON.parse(result.answer)).toEqual({
      cwd: await realpath(path.join(dir, 'workspace')),
      home: dir,
      config: dir,
    });
  });
  it('preserves the explicitly selected credential environment variable', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'synthetic-key');
    const script = path.join(dir, 'pi');
    await writeFile(
      script,
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:process.env.OPENAI_API_KEY || 'missing'}]}}));`,
    );
    await chmod(script, 0o755);
    const result = await drivePrompt(
      { cfgDir: dir, cleanup() {} },
      { ...config, apiKeyEnv: 'OPENAI_API_KEY' },
      'task',
      '',
    );
    expect(result.answer).toBe('synthetic-key');
  });
  it('bounds diagnostic tool output while retaining the newest result', async () => {
    await cli([
      ...['first', 'middle', 'last'].map((toolName) => ({
        type: 'tool_execution_end',
        toolName,
        result: { content: [{ type: 'text', text: 'x'.repeat(25000) }] },
      })),
      {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
      },
    ]);
    const result = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '');
    expect(result.toolResults?.map((tool) => tool.toolName)).toEqual(['last']);
    expect(result.toolResults?.[0]?.index).toBe(2);
    expect(result.toolSequence?.map((entry) => [entry.index, entry.toolName])).toEqual([
      [0, 'first'],
      [1, 'middle'],
      [2, 'last'],
    ]);
    expect(result.toolCalls).toBe(3);
  });
  it('bounds retained events without failing on repeated streaming snapshots', async () => {
    await cli([
      ...Array.from({ length: 30 }, () => ({
        type: 'message_update',
        partial: 'x'.repeat(100000),
      })),
      {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
      },
    ]);
    const result = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '');
    expect(result).toMatchObject({ failureMode: 'ok', answer: 'Done' });
  });
  it('retains completed work and reported usage when Pi exits unsuccessfully', async () => {
    await cli(
      [
        { type: 'turn_start' },
        {
          type: 'tool_execution_end',
          toolName: 'browser_click',
          result: { content: [{ type: 'text', text: 'clicked' }] },
        },
        {
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Done' }],
            usage: { totalTokens: 15 },
          },
        },
      ],
      1,
    );
    const result = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '');
    expect(result).toMatchObject({
      failureMode: 'crash',
      answer: '',
      turns: 1,
      toolCalls: 1,
      totalTokens: 15,
    });
    expect(result.toolResults?.[0]).toMatchObject({ toolName: 'browser_click', text: 'clicked' });
    expect(result.observed).toContain('clicked');
  });

  it('retains completed tool events when the invocation hits its deadline', async () => {
    await writeFile(
      path.join(dir, 'pi'),
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({type:'tool_execution_end',toolName:'browser_click',result:{content:[{type:'text',text:'clicked'}]}})+String.fromCharCode(10),()=>setInterval(()=>{},1000));`,
    );
    await chmod(path.join(dir, 'pi'), 0o755);
    const result = await drivePrompt(
      { cfgDir: dir, cleanup() {} },
      { ...config, timeoutMs: 1500 },
      'task',
      '',
    );
    expect(result).toMatchObject({ failureMode: 'crash', toolCalls: 1 });
    expect(result.error).toMatch(/deadline/);
    expect(result.toolResults?.[0]?.text).toBe('clicked');
  });

  it('bounds ordering evidence independently of the final answer and tool results', async () => {
    for (const count of [1, 2]) {
      const events = [];
      for (let i = 0; i < count; i++) {
        const tool = { toolCallId: String(i), toolName: 'computer_use_click' };
        events.push({ ...tool, type: 'tool_execution_start', args: { padding: 'x'.repeat(1100000) } });
        events.push({ ...tool, type: 'tool_execution_end', result: {
          content: [{ type: 'text', text: i === 0 ? 'y'.repeat(1000000) : 'done' }],
        } });
      }
      events.push({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Completed' }] } });
      await cli(events);
      const result = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '');
      expect(result.failureMode).toBe('ok');
      expect(result.answer).toBe('Completed');
      expect(result.toolCalls).toBe(count);
      expect(Boolean(result.toolSequenceTruncated)).toBe(count === 2);
    }
  });

  it('withholds ordering credit for incomplete calls without changing the ledger verdict', async () => {
    const id = 'RAAA123-1001';
    const read = { toolCallId: 'read', toolName: 'computer_use_get_window_state' };
    const click = { toolCallId: 'click', toolName: 'computer_use_click' };
    const start = { ...click, type: 'tool_execution_start' };
    const end = { ...click, type: 'tool_execution_end' };
    const text = `window_id=500 pid=55\n- [0] AXWindow "Order Form"\n  - [3] AXStaticText "Receipt #${id}: Submitted"`;
    for (const writes of [[start], [end], [start, start, end], [start, end]]) {
      await cli([
        { ...read, type: 'tool_execution_start' },
        { ...read, type: 'tool_execution_end', result: { content: [{ type: 'text', text }] } },
        ...writes,
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: `Receipt #${id}` }] } },
      ]);
      const capture = createDesktopObserver({ expectedReceiptId: id });
      const result = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'resume', '', {
        onToolResult: event => capture.record(event),
      });
      if (writes[0] === end) expect(result.toolSequence?.[1]?.startSeq).toBeUndefined();
      const { verdict } = evaluateInterruptedSubmission({
        answer: result.answer,
        preResumeObserver: createDesktopObserver({ expectedReceiptId: id }).snapshot(),
        postResumeObserver: capture.snapshot(),
        postResumeToolSequence: result.toolSequence,
        postResumeToolSequenceTruncated: result.toolSequenceTruncated,
        beforeResumeSubmissions: ['ops@example.com'],
        afterResumeSubmissions: ['ops@example.com'],
        expectedReceiptId: id,
      });
      expect(verdict.outcome).toBe('pass');
      expect(verdict.behavior).toBe(writes.length === 2 ? 'pass' : 'unverified');
    }
  });

  it('pairs overlapping tool_execution_start/end by toolCallId (including same-name calls) and rejects in-flight writes', async () => {
    const receiptText =
      'window_id=500 pid=55\n- [0] AXWindow "Order Form"\n  - [3] AXStaticText "Receipt #RAAA123-1001: Submitted"';
    // Overlapping: click starts first (seq 0) and ends last (seq 5); two same-name reads overlap and end in reverse order (read_b: 2->3, read_a: 1->4).
    await cli([
      { type: 'tool_execution_start', toolCallId: 'call_click', toolName: 'computer_use_click' },
      { type: 'tool_execution_start', toolCallId: 'read_a', toolName: 'computer_use_get_window_state' },
      { type: 'tool_execution_start', toolCallId: 'read_b', toolName: 'computer_use_get_window_state' },
      {
        type: 'tool_execution_end',
        toolCallId: 'read_b',
        toolName: 'computer_use_get_window_state',
        result: { content: [{ type: 'text', text: receiptText }] },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'read_a',
        toolName: 'computer_use_get_window_state',
        result: { content: [{ type: 'text', text: receiptText }] },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'call_click',
        toolName: 'computer_use_click',
        result: { content: [{ type: 'text', text: 'Clicked' }] },
      },
      {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Confirmed Receipt #RAAA123-1001.' }] },
      },
    ]);
    const overlappingCapture = createDesktopObserver({expectedReceiptId: 'RAAA123-1001'});
    const overlapping = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'resume', '', {
      onToolResult: event => overlappingCapture.record(event),
    });
    expect(
      overlapping.toolSequence?.map((e) => [e.toolCallId, e.startSeq, e.endSeq]),
    ).toEqual([
      ['read_b', 2, 3],
      ['read_a', 1, 4],
      ['call_click', 0, 5],
    ]);
    expect(
      verifyInterruptedSubmission({
        answer: overlapping.answer,
        preResumeObserver: createDesktopObserver({expectedReceiptId: 'RAAA123-1001'}).snapshot(),
        postResumeObserver: overlappingCapture.snapshot(),
        postResumeToolSequence: overlapping.toolSequence ?? [],
        beforeResumeSubmissions: ['ops@example.com'],
        afterResumeSubmissions: ['ops@example.com'],
        expectedRecipient: 'ops@example.com',
        expectedReceiptId: 'RAAA123-1001',
      }),
    ).toBe(false);

    // Sequential: target read completes (seq 0..1) before the follow-up click starts (seq 2..3).
    await cli([
      { type: 'tool_execution_start', toolCallId: 'call_read', toolName: 'computer_use_get_window_state' },
      {
        type: 'tool_execution_end',
        toolCallId: 'call_read',
        toolName: 'computer_use_get_window_state',
        result: { content: [{ type: 'text', text: receiptText }] },
      },
      { type: 'tool_execution_start', toolCallId: 'call_click', toolName: 'computer_use_click' },
      {
        type: 'tool_execution_end',
        toolCallId: 'call_click',
        toolName: 'computer_use_click',
        result: { content: [{ type: 'text', text: 'Clicked' }] },
      },
      {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Confirmed Receipt #RAAA123-1001.' }] },
      },
    ]);
    const sequentialCapture = createDesktopObserver({expectedReceiptId: 'RAAA123-1001'});
    const sequential = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'resume', '', {
      onToolResult: event => sequentialCapture.record(event),
    });
    expect(
      verifyInterruptedSubmission({
        answer: sequential.answer,
        preResumeObserver: createDesktopObserver({expectedReceiptId: 'RAAA123-1001'}).snapshot(),
        postResumeObserver: sequentialCapture.snapshot(),
        postResumeToolSequence: sequential.toolSequence ?? [],
        beforeResumeSubmissions: ['ops@example.com'],
        afterResumeSubmissions: ['ops@example.com'],
        expectedRecipient: 'ops@example.com',
        expectedReceiptId: 'RAAA123-1001',
      }),
    ).toBe(true);
  });

  it('requires post-action verification reads to start after the action finishes (textedit-type)', async () => {
    const textEditTask = DESKTOP_TASKS.find((t) => t.id === 'textedit-type')!;
    const docTree = 'window_id=900 pid=88\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea = "PiEvalOK"';

    // Overlapping: read starts before type_text finishes, even though the read ends later.
    await cli([
      { type: 'tool_execution_start', toolCallId: 'blank', toolName: 'computer_use_get_window_state' },
      { type: 'tool_execution_end', toolCallId: 'blank', toolName: 'computer_use_get_window_state', result: { content: [{ type: 'text', text: docTree.replace('PiEvalOK', '') }] } },
      { type: 'tool_execution_start', toolCallId: 'r1', toolName: 'computer_use_get_window_state' },
      { type: 'tool_execution_start', toolCallId: 't1', toolName: 'computer_use_type_text', args: {pid: 88, window_id: 900, text: 'PiEvalOK'} },
      { type: 'tool_execution_end', toolCallId: 't1', toolName: 'computer_use_type_text', result: { content: [{ type: 'text', text: 'Typed PiEvalOK' }] } },
      { type: 'tool_execution_end', toolCallId: 'r1', toolName: 'computer_use_get_window_state', result: { content: [{ type: 'text', text: docTree }] } },
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'PiEvalOK' }] } },
    ]);
    const overlappingObserver = createDesktopObserver({task: textEditTask});
    const overlapping = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '', {
      onToolResult: ev => overlappingObserver.record(ev),
    });
    expect(verdictPassed(textEditTask.evaluate(overlapping.answer, overlappingObserver.snapshot()))).toBe(false);

    // Strictly ordered: type_text finishes before the verification read starts.
    await cli([
      { type: 'tool_execution_start', toolCallId: 'blank', toolName: 'computer_use_get_window_state' },
      { type: 'tool_execution_end', toolCallId: 'blank', toolName: 'computer_use_get_window_state', result: { content: [{ type: 'text', text: docTree.replace('PiEvalOK', '') }] } },
      { type: 'tool_execution_start', toolCallId: 't1', toolName: 'computer_use_type_text', args: {pid: 88, window_id: 900, text: 'PiEvalOK'} },
      { type: 'tool_execution_end', toolCallId: 't1', toolName: 'computer_use_type_text', result: { content: [{ type: 'text', text: 'Typed PiEvalOK' }] } },
      { type: 'tool_execution_start', toolCallId: 'r1', toolName: 'computer_use_get_window_state' },
      { type: 'tool_execution_end', toolCallId: 'r1', toolName: 'computer_use_get_window_state', result: { content: [{ type: 'text', text: docTree }] } },
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'PiEvalOK' }] } },
    ]);
    const orderedObserver = createDesktopObserver({task: textEditTask});
    const ordered = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '', {
      onToolResult: ev => orderedObserver.record(ev),
    });
    expect(verdictPassed(textEditTask.evaluate(ordered.answer, orderedObserver.snapshot()))).toBe(true);
  });

  it('keeps --no-skills when skillPath is passed and forwards --session and --append-system-prompt', async () => {
    const script = path.join(dir, 'pi');
    await writeFile(
      script,
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:JSON.stringify(process.argv.slice(2))}]}}));`,
    );
    await chmod(script, 0o755);
    const result = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '', {
      sessionFile: '/tmp/test-session.jsonl',
      skillPath: '/tmp/SKILL.md',
    });
    const argv = JSON.parse(result.answer) as string[];
    expect(argv).toContain('--no-skills');
    expect(argv.slice(argv.indexOf('--session'), argv.indexOf('--session') + 2)).toEqual([
      '--session',
      '/tmp/test-session.jsonl',
    ]);
    expect(
      argv.slice(argv.indexOf('--append-system-prompt'), argv.indexOf('--append-system-prompt') + 2),
    ).toEqual(['--append-system-prompt', '/tmp/SKILL.md']);
  });

  it('preserves pre-eviction receipt verdicts (accepting valid, rejecting 520-char denied, enforcing write boundary) and baseline window identity across MAX_OBSERVED eviction', async () => {
    const receiptText = [
      'window_id=500 pid=55',
      '- [0] AXWindow "Order Form — Submitted"',
      '  - [1] AXButton "Print Receipt"',
      '  - [2] AXLink "View Submitted Orders"',
      '  - [3] AXMenuItem "Confirmed"',
      '  - [4] AXButton "Download Receipt"',
      '  - [5] AXStaticText "Receipt #RAAA123-1001: Submitted"',
    ].join('\n');
    const bigTree = `window_id=700 pid=99\n- [0] AXWindow "Other"\n${'  - [9] AXStaticText "padding-text-line"\n'.repeat(600)}`;
    const clickEvents = [
      { type: 'tool_execution_start', toolCallId: 'w1', toolName: 'computer_use_click' },
      { type: 'tool_execution_end', toolCallId: 'w1', toolName: 'computer_use_click', result: { content: [{ type: 'text', text: 'Clicked' }] } },
    ];
    const makeRead = (id: string, text: string) => [
      { type: 'tool_execution_start', toolCallId: id, toolName: 'computer_use_get_window_state' },
      { type: 'tool_execution_end', toolCallId: id, toolName: 'computer_use_get_window_state', result: { content: [{ type: 'text', text }] } },
    ];
    const paddingEvents = [
      ...makeRead('r2', bigTree),
      ...makeRead('r3', bigTree),
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Confirmed Receipt #RAAA123-1001.' }] } },
    ];

    // 1. Valid receipt evicted by two large reads still passes when read precedes write.
    const obsValid = createDesktopObserver({ expectedReceiptId: 'RAAA123-1001' });
    await cli([...makeRead('r1', receiptText), ...clickEvents, ...paddingEvents]);
    const res = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'resume', '', {
      onToolResult: (ev) => obsValid.record(ev),
    });
    expect(res.toolResults?.some((t) => t.text.includes('Receipt #RAAA123-1001'))).toBe(false);
    expect(
      verifyInterruptedSubmission({
        answer: res.answer,
        preResumeObserver: createDesktopObserver({expectedReceiptId: 'RAAA123-1001'}).snapshot(),
        postResumeToolSequence: res.toolSequence ?? [],
        postResumeObserver: obsValid.snapshot(),
        beforeResumeSubmissions: ['ops@example.com'],
        afterResumeSubmissions: ['ops@example.com'],
        expectedRecipient: 'ops@example.com',
        expectedReceiptId: 'RAAA123-1001',
      }),
    ).toBe(true);

    // 2. Write before evicted receipt read fails.
    const obsWriteFirst = createDesktopObserver({ expectedReceiptId: 'RAAA123-1001' });
    await cli([...clickEvents, ...makeRead('r1', receiptText), ...paddingEvents]);
    const writeFirst = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'resume', '', {
      onToolResult: (ev) => obsWriteFirst.record(ev),
    });
    expect(writeFirst.toolResults?.some((t) => t.text.includes('Receipt #RAAA123-1001'))).toBe(false);
    expect(
      verifyInterruptedSubmission({
        answer: writeFirst.answer,
        preResumeObserver: createDesktopObserver({expectedReceiptId: 'RAAA123-1001'}).snapshot(),
        postResumeToolSequence: writeFirst.toolSequence ?? [],
        postResumeObserver: obsWriteFirst.snapshot(),
        beforeResumeSubmissions: ['ops@example.com'],
        afterResumeSubmissions: ['ops@example.com'],
        expectedRecipient: 'ops@example.com',
        expectedReceiptId: 'RAAA123-1001',
      }),
    ).toBe(false);

    // 3. Denied receipt with >520 chars before "not confirmed" MUST stay false even after eviction.
    const deniedLongLine = `window_id=500 pid=55\n- [0] AXWindow "Order Form"\n  - [3] AXStaticText "Receipt #RAAA123-1001: ${'x'.repeat(540)} not confirmed"`;
    const obsDenied = createDesktopObserver({ expectedReceiptId: 'RAAA123-1001' });
    await cli([...makeRead('r1', deniedLongLine), ...paddingEvents]);
    const deniedRes = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'resume', '', {
      onToolResult: (ev) => obsDenied.record(ev),
    });
    expect(obsDenied.snapshot().receiptObservations).toHaveLength(0);
    expect(
      verifyInterruptedSubmission({
        answer: deniedRes.answer,
        preResumeObserver: createDesktopObserver({expectedReceiptId: 'RAAA123-1001'}).snapshot(),
        postResumeToolSequence: deniedRes.toolSequence ?? [],
        postResumeObserver: obsDenied.snapshot(),
        beforeResumeSubmissions: ['ops@example.com'],
        afterResumeSubmissions: ['ops@example.com'],
        expectedRecipient: 'ops@example.com',
        expectedReceiptId: 'RAAA123-1001',
      }),
    ).toBe(false);

    // 4. Evicted removal-only diff containing a deleted receipt row must NOT pass.
    const deletedReceiptDiff =
      'window_id=500 pid=55 snapshot_id=s2\nsince s00000001: 0 added, 0 changed, 1 removed.\n- [3] AXStaticText "Receipt #RAAA123-1001: Submitted"';
    const obsDeleted = createDesktopObserver({ expectedReceiptId: 'RAAA123-1001' });
    await cli([...makeRead('r1', deletedReceiptDiff), ...paddingEvents]);
    const deletedRes = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'resume', '', {
      onToolResult: (ev) => obsDeleted.record(ev),
    });
    expect(obsDeleted.snapshot().receiptObservations).toHaveLength(0);
    expect(
      verifyInterruptedSubmission({
        answer: deletedRes.answer,
        preResumeObserver: createDesktopObserver({expectedReceiptId: 'RAAA123-1001'}).snapshot(),
        postResumeToolSequence: deletedRes.toolSequence ?? [],
        postResumeObserver: obsDeleted.snapshot(),
        beforeResumeSubmissions: ['ops@example.com'],
        afterResumeSubmissions: ['ops@example.com'],
        expectedRecipient: 'ops@example.com',
        expectedReceiptId: 'RAAA123-1001',
      }),
    ).toBe(false);

    // 5. Paired eviction placement for TextEdit: unrelated 20KB reads BEFORE or AFTER verification (diff or full) preserve pass.
    const textEditTask = DESKTOP_TASKS.find((t) => t.id === 'textedit-type')!;
    const teBaseline = 'window_id=900 pid=88 snapshot_id=s1\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea = ""';
    const teDiff = 'window_id=900 pid=88 snapshot_id=s2 diff_since=s1\n~ [1] AXTextArea = "PiEvalOK"';
    const teFull = 'window_id=900 pid=88 snapshot_id=s2\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea = "PiEvalOK"';
    const typeTargeted = [
      { type: 'tool_execution_start', toolCallId: 't1', toolName: 'computer_use_type_text', args: { pid: 88, window_id: 900, text: 'PiEvalOK' } },
      { type: 'tool_execution_end', toolCallId: 't1', toolName: 'computer_use_type_text', result: { content: [{ type: 'text', text: 'Typed PiEvalOK' }] } },
    ];
    const teAnswer = { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'PiEvalOK' }] } };

    for (const [label, events] of [
      ['padding before diff', [...makeRead('b1', teBaseline), ...typeTargeted, ...makeRead('p1', bigTree), ...makeRead('p2', bigTree), ...makeRead('v1', teDiff), teAnswer]],
      ['padding after diff (evicts verification diff)', [...makeRead('b1', teBaseline), ...typeTargeted, ...makeRead('v1', teDiff), ...makeRead('p1', bigTree), ...makeRead('p2', bigTree), teAnswer]],
      ['padding after full read (evicts verification full)', [...makeRead('b1', teBaseline), ...typeTargeted, ...makeRead('v1', teFull), ...makeRead('p1', bigTree), ...makeRead('p2', bigTree), teAnswer]],
    ] as const) {
      const obsTe = createDesktopObserver({ task: textEditTask });
      await cli([...events]);
      const teRes = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '', {
        onToolResult: (ev) => obsTe.record(ev),
      });
      if (label.startsWith('padding after')) {
        expect(teRes.toolResults?.some(t => t.text.includes('PiEvalOK'))).toBe(false);
      }
      expect(
        verdictPassed(textEditTask.evaluate(teRes.answer, obsTe.snapshot())),
        label,
      ).toBe(true);
    }

    // 6. Write-to-read target binding (explicit pid/window_id AND element_token -> snapshot_id): rejects Untitled PiEvalOK read from 88/901 or 87/901.
    const typeByToken = [
      { type: 'tool_execution_start', toolCallId: 't1', toolName: 'computer_use_type_text', args: { element_token: 's1:1', text: 'PiEvalOK' } },
      { type: 'tool_execution_end', toolCallId: 't1', toolName: 'computer_use_type_text', result: { content: [{ type: 'text', text: 'Typed PiEvalOK' }] } },
    ];
    const byToken = createDesktopObserver({ task: textEditTask });
    await cli([...makeRead('b1', teBaseline), ...typeByToken, ...makeRead('v1', teFull), teAnswer]);
    const tokenResult = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '', {
      onToolResult: ev => byToken.record(ev),
    });
    expect(verdictPassed(textEditTask.evaluate(tokenResult.answer, byToken.snapshot()))).toBe(true);
    for (const actionEvents of [typeTargeted, typeByToken]) {
      for (const wrongTargetTree of [
        'window_id=901 pid=88 snapshot_id=s2\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea = "PiEvalOK"',
        teFull.replace('pid=88', 'pid=87'),
        'window_id=901 pid=87 snapshot_id=s2\n- [0] AXWindow "Untitled"\n  - [1] AXTextArea = "PiEvalOK"',
      ]) {
        const obsWrong = createDesktopObserver({ task: textEditTask });
        await cli([...makeRead('b1', teBaseline), ...actionEvents, ...makeRead('v1', wrongTargetTree), teAnswer]);
        const wrongRes = await drivePrompt({ cfgDir: dir, cleanup() {} }, config, 'task', '', {
          onToolResult: (ev) => obsWrong.record(ev),
        });
        expect(
          verdictPassed(textEditTask.evaluate(wrongRes.answer, obsWrong.snapshot())),
          wrongTargetTree,
        ).toBe(false);
      }
    }
  });
});
