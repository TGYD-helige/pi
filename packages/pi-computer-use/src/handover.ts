import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { McpToolResult } from './tool-result.js';

type Args = Record<string, unknown>;
export type WindowIdentity = {
  pid: number;
  windowId: number;
  title: string;
  snapshotId: string | undefined;
  session: unknown;
};

function record(value: unknown): Args | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Args) : undefined;
}

export function observedWindow(result: McpToolResult, args: Args): WindowIdentity | undefined {
  const state = result.structuredContent;
  if (result.isError || !state) return;
  const { pid, window_id: windowId, window_title: title } = state;
  if (
    typeof pid !== 'number' ||
    typeof windowId !== 'number' ||
    typeof title !== 'string' ||
    !title.trim() ||
    title.length > 512 ||
    (args.pid !== undefined && args.pid !== pid) ||
    (args.window_id !== undefined && args.window_id !== windowId)
  )
    return;
  return {
    pid,
    windowId,
    title,
    snapshotId: typeof state.snapshot_id === 'string' ? state.snapshot_id : undefined,
    session: args.session,
  };
}

export function matchesWindow(window: WindowIdentity, args: Args): boolean {
  const target = record(args.target);
  if (args.target !== undefined && target?.kind !== 'window') return false;
  return (
    window.session === args.session &&
    (target?.pid ?? args.pid) === window.pid &&
    (target?.window_id ?? args.window_id) === window.windowId &&
    (args.pid === undefined || args.pid === window.pid) &&
    (args.window_id === undefined || args.window_id === window.windowId)
  );
}

// The model may select a delivery route, but cannot grant itself a handover.
export function inputRoute(name: string, args: Args) {
  if (name === 'run_script' || name === 'replay_trajectory' || name === 'escalate_session')
    return 'opaque';
  if (name === 'run_steps') {
    // Steps can be nested, inline or keyed by tool. Do not infer safety from
    // the outer delivery_mode or attempt to interpret the Driver's step DSL.
    return 'batch';
  }
  if (args.scope === 'desktop' || record(args.target)?.kind === 'desktop') return 'desktop';
  if (
    args.delivery_mode === 'foreground' ||
    name === 'bring_to_front' ||
    args.foreground_fallback === true
  )
    return 'window';
  return undefined;
}

// A CLI-selected native window cannot be changed by a tool argument or a group activation.
export class WindowLock {
  windowId?: number;
  private readonly pid: number;
  readonly title: string;
  constructor(value: string | boolean) {
    const match = typeof value === 'string' ? /^([1-9]\d*):(.{1,512})$/.exec(value) : null;
    this.pid = Number(match?.[1]);
    this.title = match?.[2] ?? '';
  }

  select(name: string, args: Args): boolean {
    if (!Number.isSafeInteger(this.pid) || !this.title.trim() || inputRoute(name, args))
      return false;
    if (
      ![
        'list_windows',
        'get_window_state',
        'get_accessibility_tree',
        'verify_state',
        'click',
        'right_click',
        'type_text',
        'press_key',
        'hotkey',
        'scroll',
        'set_value',
      ].includes(name)
    )
      return false;
    if (args.pid !== undefined && args.pid !== this.pid) return false;
    if (args.session !== undefined || args.target !== undefined) return false;
    args.pid = this.pid;
    return true;
  }

  accepts(window: WindowIdentity | undefined) {
    return (
      window?.pid === this.pid && window?.windowId === this.windowId && window?.title === this.title
    );
  }
}

// A pinned title must be unique. Otherwise the observed ID disambiguates equal titles.
export function bindWindow(
  result: McpToolResult,
  args: Args,
  lock: WindowLock | undefined,
  observed: WindowIdentity | undefined,
  input: boolean,
) {
  const windows = result.structuredContent?.windows;
  if (result.isError || !Array.isArray(windows)) return false;
  const pid = lock ? args.pid : observed?.pid;
  const title = lock?.title ?? observed?.title;
  const matches = windows.filter(
    (w) => w?.pid === pid && w.title === title && (lock || w.window_id === observed?.windowId),
  );
  const row = matches[0];
  if (!row || row.is_on_screen === false || row.on_current_space === false) return false;
  if (!lock) return true;
  const id = row.window_id;
  if (
    matches.length !== 1 ||
    !Number.isSafeInteger(id) ||
    (args.window_id !== undefined && args.window_id !== id)
  )
    return false;
  lock.windowId ??= id;
  if (lock.windowId !== id || (input && !lock.accepts(observed))) return false;
  args.window_id = id;
  return true;
}

export function isNativeClick(name: string) {
  return name === 'click' || name === 'right_click';
}

// AX actions resolve a snapshot element. Middle buttons, modifiers and pixel
// arguments can instead route through a mouse event after the preflight.
export function isBoundClick(args: Args, window: WindowIdentity | undefined) {
  if (!window?.snapshotId || !matchesWindow(window, args)) return false;
  const token = args.element_token;
  const prefix = `${window.snapshotId}:`;
  return (
    typeof token === 'string' &&
    token.startsWith(prefix) &&
    /^\d+$/.test(token.slice(prefix.length)) &&
    (args.delivery_mode === undefined || args.delivery_mode === 'background') &&
    (args.scope === undefined || args.scope === 'window') &&
    (args.button === undefined || args.button === 'left' || args.button === 'right') &&
    (args.count === undefined || args.count === 1) &&
    args.target === undefined &&
    args.x === undefined &&
    args.y === undefined &&
    args.modifier === undefined &&
    !args.from_zoom &&
    !args.foreground_fallback
  );
}

// Capture identity and event counts, never keystrokes. An age alone misses
// activity that starts and ends during a long Driver operation.
const probe = promisify(execFile);
export async function desktopState(signal: AbortSignal) {
  try {
    const { stdout } = await probe(
      '/usr/bin/osascript',
      [
        '-l',
        'JavaScript',
        '-e',
        'ObjC.import("AppKit");ObjC.import("CoreGraphics");' +
          '[$.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier,' +
          '$.CGEventSourceCounterForEventType(1,10),' +
          'Math.min(...[10,11,12].map(t=>$.CGEventSourceSecondsSinceLastEventType(1,t)))].join(" ")',
      ],
      { signal, timeout: 1500, maxBuffer: 1024 },
    );
    const [pid = NaN, keys = NaN, age = NaN] = stdout.trim().split(/\s+/).map(Number);
    if (
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      Number.isSafeInteger(keys) &&
      keys >= 0 &&
      Number.isFinite(age) &&
      age >= 0
    )
      return { pid, keys, idle: age >= 3 };
  } catch {
    signal.throwIfAborted();
  }
}

export const pausedInput = {
  code: 'input_paused',
  message:
    'Input was not sent. Desktop control is paused or keyboard idle status could not be confirmed.',
  recovery:
    'Stop, report pending actions and wait for the user to run /computer-use-resume. Read the target again before acting. Do not automatically retry.',
};

export function interruption(result: McpToolResult, changed: boolean) {
  const state = result.structuredContent;
  if (state?.code === 'input_paused') return pausedInput;
  const index = state?.failed_step;
  const step =
    typeof index === 'number' && Array.isArray(state?.steps)
      ? record(state.steps[index])
      : undefined;
  const activated = state?.self_activation_suppressed === false;
  if (!changed && !activated && state?.code !== 'user_takeover' && step?.code !== 'user_takeover')
    return;
  const message =
    step?.code === 'user_takeover' && typeof index === 'number'
      ? `Desktop input paused at step ${index + 1}. Driver reported ${index} successful steps before the interruption. Verify their effects.`
      : activated
        ? 'Desktop input paused. Cua Driver reported self_activation_suppressed=false. The app may have taken focus.'
        : 'Desktop input paused. Control changed or could not be verified. The action may already have taken effect.';
  return {
    code: 'input_interrupted',
    message,
    ...(typeof step?.message === 'string'
      ? { cause: { source: 'Cua Driver', message: step.message.slice(0, 1024) } }
      : {}),
    recovery:
      'Report completed and uncertain steps. Wait for the user to run /computer-use-resume, then inspect the target and receipt before any further input. Never replay the batch.',
  };
}
