import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import { pickScreenshotProvenance, toPiToolResult } from '../tool-result.js';

describe('toPiToolResult', () => {
  it.each([
    'oversized',
    'fifth block',
  ])('keeps an unread %s uncertain despite an explicit refusal', (variant) => {
    const refusal = { status: 'refused', code: 'stale_element_token' };
    const content =
      variant === 'oversized'
        ? [
            JSON.stringify(refusal),
            JSON.stringify({ padding: 'x'.repeat(70_000), effect: 'partial' }),
          ]
        : ['one', 'two', 'three', 'four', '{"effect":"partial","delivery":{"delivered_count":1}}'];
    const result = toPiToolResult(
      {
        isError: true,
        ...(variant === 'fifth block' ? { structuredContent: refusal } : {}),
        content: content.map((text) => ({ type: 'text', text })),
      },
      'click',
    );
    expect(result.details).not.toHaveProperty('status', 'refused');
    expect(result.structuredContent?.error).toMatchObject({
      code: 'driver_tool_failed',
      message: expect.stringContaining('execution outcome is unknown'),
      recovery: expect.stringContaining('current target state'),
    });
  });

  it('keeps delivery evidence without advertising a conflicting refused effect', () => {
    const result = toPiToolResult(
      {
        isError: true,
        structuredContent: { effect: 'refused', delivery: { delivered_count: 1 } },
      },
      'click',
    );
    expect(result.details).toMatchObject({ delivery: { delivered_count: 1 } });
    expect(result.details).not.toHaveProperty('effect', 'refused');
    expect(result.structuredContent?.error.cause?.message).not.toContain('refused');
  });

  it('uses vetted setup arguments before the plain-text guide fallback', () => {
    const next_call = {
      tool: 'browser_prepare',
      arguments: { pid: 123, window_id: 456, strategy: { kind: 'existing_profile' } },
    };
    const result = toPiToolResult(
      {
        isError: true,
        structuredContent: { code: 'tool_invocation_failed' },
        content: [
          { type: 'text', text: 'browser_requires_setup' },
          {
            type: 'text',
            text: JSON.stringify({
              status: 'refused',
              refusal: { code: 'browser_requires_setup', detail: { next_call } },
            }),
          },
        ],
      },
      'get_browser_state',
      undefined,
      { session: 'checkout' },
    );
    expect(result.details?.next_call).toEqual({
      ...next_call,
      arguments: { ...next_call.arguments, session: 'checkout' },
    });
  });
  it.each([
    [5_000, 'partial'],
    [70_000, undefined],
    [0, undefined],
  ])('retains evidence or reports uncertainty for a JSON error with %s padding', (padding, effect) => {
    const text = padding
      ? JSON.stringify({
          private: 'private-data'.repeat(Math.ceil(padding / 12)),
          effect: 'partial',
        })
      : '{"effect":"partial"';
    const result = toPiToolResult(
      {
        isError: true,
        structuredContent: { code: 'stale_element_token' },
        content: [{ type: 'text', text }],
      },
      'click',
    );
    expect(result.details?.effect).toBe(effect);
    expect(result.details).not.toHaveProperty('status', 'refused');
    expect(result.structuredContent?.error).toMatchObject({
      code: 'driver_tool_failed',
      message: expect.stringContaining(
        effect ? 'partially took effect' : 'execution outcome is unknown',
      ),
      recovery: expect.stringContaining('current target state'),
    });
    expect(result.structuredContent?.error.recovery).not.toContain('computer_use_get_window_state');
  });

  it.each([
    'session_cleanup_pending',
    'session_cleanup_partial',
  ])('keeps %s and its flags when cleanup made progress', (code) => {
    const result = toPiToolResult(
      {
        isError: true,
        structuredContent: {
          code,
          effect: 'partial',
          delivery: { delivered_count: 1 },
          cleanup_complete: false,
          cleanup_in_progress: code === 'session_cleanup_pending',
        },
      },
      'end_session',
    );
    expect(result.details).toMatchObject({
      code,
      cleanup_complete: false,
      cleanup_in_progress: code === 'session_cleanup_pending',
    });
    expect(result.structuredContent?.error).toMatchObject({
      code,
      recovery: expect.stringContaining('computer_use_end_session again for the same session'),
    });
    expect(result.details).not.toHaveProperty('status', 'refused');
  });
  it.each([
    ['browser_ref_stale', 'Omit the old continuation'],
    ['browser_binding_stale', 'Rediscover the browser target'],
    ['browser_tab_not_found', 'Rediscover the browser target'],
    ['browser_tab_required', 'same session'],
    ['browser_input_incomplete', 'do not automatically repeat the full input'],
    ['browser_binding_ambiguous', 'more than one browser target'],
    ['browser_origin_outside_scope', 'outside the approved scope'],
  ])('retains fixed recovery for %s while preserving upstream cause', (code, hint) => {
    const result = toPiToolResult(
      {
        content: [{ type: 'text', text: `refused (${code}): driver reason` }],
        structuredContent: {
          status: 'refused',
          refusal: {
            code,
            message: 'driver reason',
            detail: {
              continuation: 'cont-1',
            },
          },
        },
      },
      'get_browser_state',
      undefined,
      { target_id: 'target-1', tab_id: 'tab-1', session: 'checkout', continuation: 'cont-1' },
    );
    expect(result.isError).toBe(true);
    expect(result.details?.code).toBe(code);
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining(hint),
    });
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining(`Cause (Cua Driver): refused (${code}): driver reason`),
    });
    if (code === 'browser_ref_stale')
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining('computer_use_get_browser_state'),
      });
    expect(JSON.stringify(result)).not.toContain('outcome is unknown');
  });

  it('preserves unrecognized driver refusal code and message in Cause', () => {
    const result = toPiToolResult(
      {
        content: [{ type: 'text', text: 'refused (driver_custom_code): window is minimized' }],
        structuredContent: {
          status: 'refused',
          refusal: { code: 'driver_custom_code', message: 'window is minimized' },
        },
      },
      'page',
    );
    expect(result).toMatchObject({
      isError: true,
      details: { status: 'refused', code: 'driver_custom_code' },
      structuredContent: {
        error: {
          code: 'driver_custom_code',
          message: 'Cua Driver refused the request.',
          cause: {
            source: 'Cua Driver',
            code: 'driver_custom_code',
            message: 'refused (driver_custom_code): window is minimized',
          },
        },
      },
    });
  });

  it.each([
    ['session_not_started', 'session_not_started'],
    ['driver_custom_code', 'driver_custom_code'],
  ])('preserves refusal from error text alongside generic structured metadata (%s)', (code, expected) => {
    const result = toPiToolResult(
      {
        isError: true,
        structuredContent: { code: 'tool_invocation_failed' },
        content: [
          { type: 'text', text: 'Invocation failed.' },
          {
            type: 'text',
            text: JSON.stringify({ status: 'refused', code, message: 'driver detail' }),
          },
        ],
      },
      'get_session',
    );
    expect(result).toMatchObject({
      isError: true,
      details: { status: 'refused' },
      structuredContent: {
        error: {
          code: expected,
          message: 'Cua Driver refused the request.',
          cause: { source: 'Cua Driver', message: expect.stringContaining('Invocation failed.') },
        },
      },
    });
  });

  it('recognizes the exact missing-target diagnostic in a separate text block', () => {
    const result = toPiToolResult(
      {
        isError: true,
        structuredContent: { code: 'tool_invocation_failed' },
        content: [
          { type: 'text', text: 'Invocation failed.' },
          { type: 'text', text: 'Missing required integer field: pid' },
        ],
      },
      'get_browser_state',
      undefined,
      { session: 'checkout', tab_id: 'tab-1' },
    );
    expect(result.structuredContent?.error).toMatchObject({
      code: 'browser_target_required',
      recovery: expect.stringContaining('same session'),
    });
  });

  it.each([
    {
      code: 'window_id_not_found',
      tool: 'get_window_state',
      recoveryTool: 'computer_use_list_windows',
      structuredContent: {
        code: 'window_id_not_found',
        pid: 123,
        window_id: 456,
        hint: 'private-cua-payload',
        next_call: { tool: 'list_windows', arguments: { pid: 123 } },
      },
    },
    {
      code: 'stale_element_token',
      tool: 'click',
      recoveryTool: 'computer_use_get_window_state',
      structuredContent: {
        status: 'refused',
        refusal: { code: 'stale_element_token', message: 'private-cua-payload' },
        hint: 'private-cua-payload',
        next_call: { tool: 'get_window_state', arguments: {} },
      },
    },
    {
      code: 'stale_revision',
      tool: 'click',
      recoveryTool: 'computer_use_get_window_state',
      structuredContent: {
        status: 'refused',
        refusal: {
          code: 'stale_revision',
          message: 'private-cua-payload',
          reason: 'changed',
          expected: 10,
          current: 11,
        },
      },
    },
    {
      code: 'session_ended',
      tool: 'list_windows',
      recoveryTool: 'computer_use_start_session',
      structuredContent: {
        status: 'refused',
        refusal: { code: 'session_ended', message: 'private-cua-payload' },
      },
    },
    ...['session_cleanup_pending', 'session_cleanup_partial'].map((code) => ({
      code,
      tool: 'end_session',
      recoveryTool: 'computer_use_end_session',
      structuredContent: {
        code,
        session: 'private-cua-payload',
        cleanup_complete: false,
        cleanup_in_progress: code === 'session_cleanup_pending',
        failed_hooks: [{ hook: 'browser', error: 'private-cua-payload' }],
      },
    })),
  ])('keeps safe recovery for $code', ({ code, tool, recoveryTool, structuredContent }) => {
    const result = toPiToolResult(
      {
        isError: true,
        content: [{ type: 'text', text: 'private-cua-payload' }],
        structuredContent,
      },
      tool,
      undefined,
      { pid: 123, window_id: 456, session: 'checkout' },
    );
    expect(result).toMatchObject({ isError: true, details: { code } });
    if ('cleanup_in_progress' in structuredContent) {
      expect(result.details).toMatchObject({
        cleanup_complete: false,
        cleanup_in_progress: structuredContent.cleanup_in_progress,
      });
    }
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining(recoveryTool) });
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining('Cause (Cua Driver): private-cua-payload'),
    });
    if (
      ['window_id_not_found', 'stale_element_token', 'stale_revision', 'session_ended'].includes(
        code,
      )
    ) {
      expect(result.details).toMatchObject({ status: 'refused' });
      expect(JSON.stringify(result)).not.toContain('outcome is unknown');
    }
  });

  it('recovers an ended named session from the MCP invocation error wrapper', () => {
    const result = toPiToolResult(
      {
        isError: true,
        content: [
          {
            type: 'text',
            text: "session has ended; tool call 'get_window_state' was rejected. Call start_session with session 'checkout' to start it again, or use a new session label.",
          },
        ],
        structuredContent: { code: 'tool_invocation_failed', exit_code: 1 },
      },
      'get_window_state',
      undefined,
      { session: 'checkout' },
    );
    expect(result).toMatchObject({
      isError: true,
      details: { code: 'session_ended', status: 'refused' },
      structuredContent: {
        error: { code: 'session_ended', message: 'Cua Driver refused the request.' },
      },
    });
    expect(result.content[0]).toMatchObject({
      text: expect.not.stringContaining('outcome is unknown'),
    });
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining('computer_use_start_session'),
    });
  });

  it.each([
    ['confirmed', 'structured'],
    ['partial', 'structured'],
    ['confirmed', 'text'],
    ['partial', 'text'],
    ['partial', 'mixed'],
    ['partial', 'mixed with summary'],
  ] as const)('does not infer a refusal after a %s effect in a %s error', (effect, format) => {
    const failure = {
      code: 'stale_element_token',
      effect,
      delivery: { mode: 'background', delivered_count: 1 },
    };
    const result = toPiToolResult(
      {
        isError: true,
        ...(format === 'structured'
          ? { structuredContent: failure }
          : { content: [{ type: 'text', text: JSON.stringify(failure) }] }),
        ...(format.startsWith('mixed') ? { structuredContent: { code: failure.code } } : {}),
        ...(format === 'mixed with summary'
          ? {
              content: [
                { type: 'text', text: 'Action failed.' },
                { type: 'text', text: JSON.stringify(failure) },
              ],
            }
          : {}),
      },
      'click',
    );

    expect(result.details).toMatchObject({ effect });
    expect(result.details).not.toHaveProperty('status', 'refused');
    expect(result.structuredContent?.error.code).toBe('driver_tool_failed');
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining(
        effect === 'confirmed' ? 'took effect' : 'partially took effect',
      ),
    });
    expect(JSON.stringify(result)).toContain('Inspect the current target state before retrying');
    expect(result.structuredContent?.error.recovery).not.toContain('computer_use_get_window_state');
  });

  it.each([
    { effect: 'unverifiable' },
    { effect: 'suspected_noop' },
    { delivery: { delivered_count: 1 } },
  ])('preserves an uncertain outcome when refusal conflicts with action evidence %j', (evidence) => {
    const result = toPiToolResult(
      { isError: true, structuredContent: { code: 'stale_element_token', ...evidence } },
      'click',
    );
    expect(result.details).toMatchObject(evidence);
    expect(result.details).not.toHaveProperty('status', 'refused');
    expect(result.structuredContent?.error).toMatchObject({
      code: 'driver_tool_failed',
      message: expect.stringContaining('execution outcome is unknown'),
      recovery: 'Inspect the current target state before retrying any action.',
    });
    expect(result.structuredContent?.error.recovery).not.toContain('computer_use_get_window_state');
  });

  it.each([
    {},
    { include_screenshot: false, display_only: true },
  ])('recovers macOS window owner mismatch without widening read options %j', (readOptions) => {
    const result = toPiToolResult(
      {
        isError: true,
        content: [{ type: 'text', text: 'private-cua-payload' }],
        structuredContent: {
          code: 'window_owner_pid_mismatch',
          pid: 123,
          window_id: 456,
          owner_pid: 789,
          owner_app_name: 'private-cua-payload',
          suggestion: 'private-cua-payload',
          next_call: { tool: 'run_script', arguments: { code: 'private-cua-payload' } },
        },
      },
      'get_window_state',
      undefined,
      { pid: 123, window_id: 456, session: 'checkout', ...readOptions },
    );
    expect(result).toMatchObject({
      isError: true,
      details: {
        code: 'window_owner_pid_mismatch',
        owner_pid: 789,
      },
    });
    expect(result.details?.next_call).toEqual(
      Object.keys(readOptions).length
        ? undefined
        : {
            tool: 'get_window_state',
            arguments: { pid: 789, window_id: 456, session: 'checkout' },
          },
    );
    expect(result.content[0]).toMatchObject({
      text: expect.stringMatching(
        /computer_use_get_window_state.*789|789.*computer_use_get_window_state/s,
      ),
    });
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining('same window ID, session and read options'),
    });
    expect(result.details).toMatchObject({ status: 'refused' });
    expect(JSON.stringify(result)).not.toContain('outcome is unknown');
    expect(result.structuredContent?.error.recovery).not.toContain('run_script');
  });

  it.each([
    undefined,
    'checkout',
  ])('preserves real driver refusal cause and caller session %s', (session) => {
    const result = toPiToolResult(
      {
        content: [{ type: 'text', text: 'refused (browser_requires_setup): debug port closed' }],
        structuredContent: {
          status: 'refused',
          refusal: {
            code: 'browser_requires_setup',
            message: 'debug port closed',
            detail: {
              next_call: {
                tool: 'browser_prepare',
                arguments: {
                  pid: 123,
                  window_id: 456,
                  session: 'ignored-session',
                  strategy: { kind: 'existing_profile' },
                  allow_launch: true,
                },
              },
            },
          },
        },
      },
      'get_browser_state',
      undefined,
      { session },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error.cause?.message).toContain('debug port closed');
    expect(result.details?.next_call).toEqual({
      tool: 'browser_prepare',
      arguments: {
        pid: 123,
        window_id: 456,
        strategy: { kind: 'existing_profile' },
        ...(session ? { session } : {}),
      },
    });
  });

  it('preserves text-only results when structured content is absent', () => {
    expect(
      toPiToolResult({ content: [{ type: 'text', text: 'Action executed with details.' }] })
        .content,
    ).toEqual([{ type: 'text', text: 'Action executed with details.' }]);
  });

  it('bounds text and structured elements without dropping image content', () => {
    const result = toPiToolResult({
      content: [
        { type: 'image', data: 'image-base64', mimeType: 'image/png' },
        { type: 'text', text: `${'tree row\n'.repeat(8_000)}` },
      ],
      structuredContent: {
        tree_markdown: 'tree row\n'.repeat(8_000),
        elements: Array.from({ length: 4_000 }, (_, index) => ({
          element_index: index,
          element_token: `token-${index}`,
          label: 'x'.repeat(40),
        })),
      },
    });

    expect(result.content[0]).toEqual({
      type: 'image',
      data: 'image-base64',
      mimeType: 'image/png',
    });
    expect(result.content[1]?.type).toBe('text');
    expect((result.content[1] as { text: string }).text).toContain('truncated output');
    expect(result.details?.truncated).toBe(true);
    const boundedPayload = {
      content: result.content.filter((item) => item.type === 'text'),
      details: result.details,
    };
    expect(Buffer.byteLength(JSON.stringify(boundedPayload), 'utf8')).toBeLessThanOrEqual(
      DEFAULT_MAX_BYTES,
    );
  });

  it.each([1996, 1997, 1998])('counts separators between text blocks after %i rows', (rows) => {
    const result = toPiToolResult({
      content: [
        { type: 'text', text: 'row\n'.repeat(rows) },
        { type: 'text', text: 'tail\n'.repeat(100) },
      ],
    });
    const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');
    expect(text.split('\n').length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
  });

  it.each([
    'browser_requires_setup',
    'browser_consent_required',
  ])('keeps vetted setup recovery for %s without raw payloads', (code) => {
    const result = toPiToolResult(
      {
        isError: true,
        content: [{ type: 'text', text: `${code}: test-token` }],
        structuredContent: {
          code,
          hint: 'test-token',
          detail: {
            next_call: {
              tool: 'browser_prepare',
              arguments: {
                pid: 123,
                window_id: 456,
                strategy: { kind: 'existing_profile', private: 'test-token' },
                session: 'test-token',
                allow_launch: true,
              },
            },
          },
        },
      },
      'get_browser_state',
    );
    expect(JSON.stringify(result)).toContain('browser_prepare');
    expect(result.structuredContent?.error.cause?.message).toBe(`${code}: test-token`);
    expect(result.details).toMatchObject({
      code,
      next_call: {
        tool: 'browser_prepare',
        arguments: { pid: 123, window_id: 456, strategy: { kind: 'existing_profile' } },
      },
    });
    expect(result.structuredContent?.error.recovery).not.toContain('allow_launch');
  });

  it('reads a bounded JSON setup refusal and preserves setup next_call', () => {
    const payload = {
      error: {
        code: 'browser_requires_setup',
        detail: {
          next_call: {
            tool: 'browser_prepare',
            arguments: { pid: 1, window_id: 2, strategy: { kind: 'existing_profile' } },
          },
        },
      },
    };
    const result = toPiToolResult(
      { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }] },
      'get_browser_state',
    );
    expect(result.details).toMatchObject({
      code: 'browser_requires_setup',
      next_call: { tool: 'browser_prepare' },
    });
  });

  it('uses a fixed browser guide when suggested setup arguments are unsafe', () => {
    const result = toPiToolResult(
      {
        isError: true,
        content: [{ type: 'text', text: 'browser setup required' }],
        structuredContent: {
          code: 'browser_requires_setup',
          detail: {
            next_call: {
              tool: 'run_script',
              arguments: { pid: 'bad', script: 'noop' },
            },
          },
        },
      },
      'get_browser_state',
    );
    expect(result.details).toMatchObject({
      next_call: { tool: 'get_guide', arguments: { topic: 'browser' } },
    });
    expect(result.structuredContent?.error.recovery).not.toContain('run_script');
    expect(result.structuredContent?.error.cause?.message).toBe('browser setup required');
  });

  it('extracts upstream message from parsed text envelopes when structuredContent is only a generic wrapper', () => {
    const paddedJson = JSON.stringify({
      padding: 'p'.repeat(5000),
      error: { code: 'driver_custom_error', message: 'actionable text envelope diagnostic' },
    });
    const result = toPiToolResult(
      {
        isError: true,
        structuredContent: { code: 'tool_invocation_failed' },
        content: [{ type: 'text', text: paddedJson }],
      },
      'get_window_state',
    );
    expect(result.structuredContent?.error.cause?.message).toBe(
      'driver_custom_error: actionable text envelope diagnostic',
    );
  });

  it('strips copied next_call from details when execution outcome is uncertain', () => {
    const result = toPiToolResult(
      {
        isError: true,
        structuredContent: {
          effect: 'unverifiable',
          code: 'driver_timeout',
          message: 'operation timed out after dispatch',
          next_call: { tool: 'click', arguments: { x: 10, y: 20 } },
        },
      },
      'click',
    );
    expect(result.structuredContent?.error.message).toContain('execution outcome is unknown');
    expect(result.details?.next_call).toBeUndefined();
  });

  it('strips execution metadata and inspection next_call when a preflight check prevented dispatch', () => {
    const result = toPiToolResult(
      {
        isError: true,
        structuredContent: {
          effect: 'unverifiable',
          delivery: { mode: 'background', delivered_count: 1 },
          escalation: { target: 'page', reason: 'effect_unconfirmed' },
          hint: 'Retry the inspection call.',
          next_call: { tool: 'get_window_state', arguments: {} },
          message: 'preflight blocked',
        },
      },
      'click',
      {
        notDispatched: 'The action was not dispatched.',
        recovery: 'Inspect current state before retrying.',
      },
    );
    expect(result.structuredContent?.error.message).toBe('The action was not dispatched.');
    expect(result.structuredContent?.error.recovery).toBe('Inspect current state before retrying.');
    expect(result.details?.next_call).toBeUndefined();
    expect(result.details?.effect).toBeUndefined();
    expect(result.details?.delivery).toBeUndefined();
    expect(result.details?.escalation).toBeUndefined();
  });

  it('does not promote mutating retry guidance when execution outcome is unknown', () => {
    const result = toPiToolResult(
      {
        isError: true,
        content: [{ type: 'text', text: 'Action could not be confirmed.' }],
        structuredContent: {
          hint: 'Retry the click immediately.',
          next_call: { tool: 'click', arguments: { x: 10, y: 20 } },
        },
      },
      'click',
    );
    expect(result.structuredContent?.error.message).toContain('execution outcome is unknown');
    expect(result.structuredContent?.error.recovery).toBeUndefined();
    expect(result.details?.next_call).toBeUndefined();
    expect(result.details?.hint).toBeUndefined();
  });

  it('keeps read-only inspection next_call while omitting unverified upstream hint when execution outcome is unknown', () => {
    const result = toPiToolResult(
      {
        isError: true,
        content: [{ type: 'text', text: 'Action could not be confirmed.' }],
        structuredContent: {
          hint: 'Retry the click immediately.',
          next_call: { tool: 'get_window_state', arguments: { pid: 1 } },
        },
      },
      'click',
    );
    const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(result.structuredContent?.error.message).toContain('execution outcome is unknown');
    expect(result.structuredContent?.error.recovery).toBe(
      'Suggested call: {"tool":"get_window_state","arguments":{"pid":1}}',
    );
    expect(text).toContain('Suggested call: {"tool":"get_window_state","arguments":{"pid":1}}');
    expect(text).not.toContain('Retry the click immediately.');
    expect(result.details?.next_call).toEqual({
      tool: 'get_window_state',
      arguments: { pid: 1 },
    });
    expect(result.details?.hint).toBeUndefined();
  });

  it('exercises the uncertain-outcome branch for mutating vs read-only next_call with effect=unverifiable', () => {
    const mutating = toPiToolResult(
      {
        isError: true,
        content: [{ type: 'text', text: 'Action could not be confirmed.' }],
        structuredContent: {
          effect: 'unverifiable',
          hint: 'Retry the click immediately.',
          next_call: { tool: 'click', arguments: { x: 10, y: 20 } },
        },
      },
      'click',
    );
    expect(mutating.structuredContent?.error.message).toBe(
      'Cua Driver reported a failure, and the execution outcome is unknown.',
    );
    expect(mutating.structuredContent?.error.recovery).toBe(
      'Inspect the current target state before retrying any action.',
    );
    expect(mutating.details?.next_call).toBeUndefined();
    expect(mutating.details?.hint).toBeUndefined();

    const readOnly = toPiToolResult(
      {
        isError: true,
        content: [{ type: 'text', text: 'Action could not be confirmed.' }],
        structuredContent: {
          effect: 'unverifiable',
          hint: 'Retry the click immediately.',
          next_call: { tool: 'get_window_state', arguments: { pid: 1 } },
        },
      },
      'click',
    );
    const readOnlyText = readOnly.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(readOnly.structuredContent?.error.message).toBe(
      'Cua Driver reported a failure, and the execution outcome is unknown.',
    );
    expect(readOnly.structuredContent?.error.recovery).toBe(
      'Inspect the current target state before retrying any action. Suggested call: {"tool":"get_window_state","arguments":{"pid":1}}',
    );
    expect(readOnlyText).not.toContain('Retry the click immediately.');
    expect(readOnly.details?.next_call).toEqual({
      tool: 'get_window_state',
      arguments: { pid: 1 },
    });
    expect(readOnly.details?.hint).toBeUndefined();
  });

  it('strips suppressed fields before bounding oversized details previews', () => {
    const result = toPiToolResult(
      {
        isError: true,
        content: [{ type: 'text', text: 'Action could not be confirmed.' }],
        structuredContent: {
          effect: 'unverifiable',
          hint: 'Retry the click immediately.',
          next_call: { tool: 'click', arguments: { x: 10, y: 20 } },
          blob: 'x'.repeat(40_000),
        },
      },
      'click',
    );
    const serializedDetails = JSON.stringify(result.details ?? {});
    expect(serializedDetails).not.toContain('Retry the click immediately.');
    expect(serializedDetails).not.toContain('"next_call"');
  });

  it('counts text block wrappers within the aggregate byte limit', () => {
    const result = toPiToolResult(
      {
        content: Array.from({ length: 1990 }, () => ({ type: 'text', text: 'x' })),
        structuredContent: Object.fromEntries(
          Array.from({ length: 10 }, (_, i) => [`field${i}`, 'x'.repeat(2500)]),
        ),
      },
      'get_config',
    );
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
  });

  describe('model-visible enrichment', () => {
    it.each([
      false,
      true,
    ])('exposes action delivery and verification evidence with isError=%s', (isError) => {
      const structuredContent = {
        effect: 'unverifiable',
        delivery: { mode: 'background', delivered_count: 1 },
        evidence: [{ kind: 'value_readback', detail: 'Readback unavailable.' }],
        escalation: { target: 'page', reason: 'effect_unconfirmed' },
      };
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Action dispatched.' }],
          structuredContent,
          isError,
        },
        'type_text',
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');

      expect(text).toContain('unverifiable');
      expect(text).toContain('"delivered_count":1');
      if (isError) expect(text).not.toContain('Readback unavailable.');
      else expect(text).toContain('Readback unavailable.');
      expect(text).toContain('effect_unconfirmed');
      if (isError)
        expect(result.details).toMatchObject({
          effect: 'unverifiable',
          delivery: { delivered_count: 1 },
        });
      else expect(result.details).toEqual(structuredContent);
      expect(Boolean(result.isError)).toBe(isError);
    });

    it('keeps action evidence bounded and visible after oversized driver text', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Action dispatched.\n'.repeat(8_000) }],
          structuredContent: {
            effect: 'partial',
            delivery: { mode: 'background', delivered_count: 1 },
            evidence: Array.from({ length: 2_000 }, () => ({
              kind: 'value_readback',
              detail: 'x'.repeat(200),
            })),
            hint: 'Read current state before repeating.',
          },
        },
        'type_text',
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');

      expect(text).toContain('partial');
      expect(text).toContain('"delivered_count":1');
      expect(text).toContain('Read current state before repeating.');
      expect(text).toContain('evidence truncated');
      expect(text.split('\n').length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    });

    it('includes recovery guidance only once when enriching all structured fields', () => {
      const result = toPiToolResult(
        { structuredContent: { hint: 'Read the window again.' } },
        'verify_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text.match(/Read the window again\./g)).toHaveLength(1);
    });

    it.each([false, true])('exposes upstream recovery guidance with isError=%s', (isError) => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Action could not be confirmed.' }],
          structuredContent: {
            hint: 'Read the page before repeating the action.',
            next_call: {
              tool: 'get_browser_state',
              arguments: { target_id: 'bt-123', tab_id: 'tab-456' },
            },
          },
          isError,
        },
        'browser_select',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      if (isError) {
        expect(text).toContain('Read the current target state');
        expect(text).toContain('Cause (Cua Driver): Action could not be confirmed.');
        expect(text).not.toContain('Read the page before repeating the action.');
        expect(text).toContain('get_browser_state');
        expect(text).toContain('bt-123');
      } else {
        expect(text).toContain('Read the page before repeating the action.');
        expect(text).toContain('get_browser_state');
        expect(text).toContain('bt-123');
        expect(text).toContain('tab-456');
      }
    });

    it.each([
      {
        snapshot_id: 'p7',
        refs: [{ ref: 'p7:0', node: 'BUTTON', label: 'Pay', frame: 'main' }],
      },
      {
        snapshot: { id: 'p7', format: 'semantic_v2', complete: false, continuation: 'bc-next' },
        refs: [{ ref: 'p7:0', role: 'button', name: 'Pay', actions: ['click'] }],
        content_refs: [{ ref: 'p7:1', role: 'paragraph', name: 'Order summary' }],
        outline: 'Order summary: total 12.00',
      },
    ])('exposes browser snapshot references and semantic content: %j', (snapshot) => {
      const structuredContent = {
        status: 'ok',
        mode: 'snapshot',
        target_id: 'bt-123',
        tab_id: 'tab-456',
        ...snapshot,
      };
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'snapshot p7: 1 interactive element(s)' }],
          structuredContent,
        },
        'get_browser_state',
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');
      expect(text).toContain('tab-456');
      expect(text).toContain('p7:0');
      expect(text).toContain('Pay');
      if ('content_refs' in snapshot) {
        expect(text).toContain('p7:1');
        expect(text).toContain('Order summary: total 12.00');
        expect(text).toContain('bc-next');
      }
      expect(result.details).toEqual(structuredContent);
    });

    it.each([
      [
        'install_extension',
        {
          version: '0.2.1',
          target: 'aarch64-apple-darwin',
          trust: 'publisher-verified',
          license: 'LicenseRef-Mixed',
          download_size: 426075949,
          installed: false,
        },
        ['0.2.1', 'aarch64-apple-darwin', 'publisher-verified', 'LicenseRef-Mixed', '426075949'],
      ],
      [
        'browser_dialog',
        { present: true, dialog_id: 'dialog-12', kind: 'confirm' },
        ['dialog-12', 'confirm'],
      ],
      [
        'browser_prepare',
        {
          prepared_pid: 12345,
          attachment: { next_action: 'retry_browser_prepare', relaunch_required: true },
        },
        ['12345', 'retry_browser_prepare'],
      ],
      [
        'parse_visual_regions',
        {
          capture: {
            capture_id: 'capture-123',
            action_coordinate_space: { type: 'affine', m11: 0.5, m22: 0.5, tx: 4, ty: 8 },
          },
          regions: [
            {
              id: 'r1',
              kind: 'text',
              text: 'Submit',
              bounds: { x: 10, y: 20, width: 30, height: 40 },
            },
          ],
          warnings: ['low confidence'],
        },
        ['capture-123', 'Submit', 'bounds', 'action_coordinate_space', 'low confidence'],
      ],
      [
        'get_session',
        { session: 'checkout', state: 'active', expires_in_seconds: 120, recording_active: true },
        ['checkout', 'expires_in_seconds', 'recording_active'],
      ],
      [
        'get_session_state',
        { session: 'checkout', desktop_unlocked: false },
        ['checkout', 'desktop_unlocked', 'false'],
      ],
      [
        'list_sessions',
        { sessions: [{ session: 'checkout', state: 'active' }], next_cursor: 'o:1' },
        ['checkout', 'o:1'],
      ],
      [
        'get_config',
        { version: '0.34.0', max_image_dimension: 1560, agent_cursor: { enabled: false } },
        ['1560', 'agent_cursor', 'false'],
      ],
      [
        'get_agent_cursor_state',
        { enabled: false, theme: { id: 'my-theme' }, position: { x: 5, y: 8 } },
        ['my-theme', 'position', 'false'],
      ],
      [
        'verify_state',
        {
          status: 'unknown',
          stable: false,
          predicates: [{ index: 0, status: 'unknown', unknown_reason: 'stability_unproven' }],
        },
        ['stable', 'predicates', 'stability_unproven'],
      ],
    ] as const)('exposes structured results from %s', (toolName, structuredContent, expected) => {
      const result = toPiToolResult(
        { content: [{ type: 'text', text: 'Summary only.' }], structuredContent },
        toolName,
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');
      for (const value of expected) expect(text).toContain(value);
      expect(result.details).toEqual(structuredContent);
    });

    it('preserves opaque capabilities and all snapshot sections under large output', () => {
      const continuation = `bc-${'opaque'.repeat(100)}`;
      const structuredContent = {
        mode: 'snapshot',
        target_id: 'bt-123',
        tab_id: 'tab-456',
        snapshot: { id: 'p7', format: 'semantic_v2', complete: false, continuation },
        refs: Array.from({ length: 100 }, (_, index) => ({
          ref: `p7:${index}`,
          name: '界'.repeat(10_000),
          actions: ['click'],
        })),
        content_refs: [{ ref: 'p7:100', name: 'Article content' }],
        outline: 'Readable page text',
      };
      const result = toPiToolResult(
        {
          content: [
            { type: 'text', text: 'row\n'.repeat(4000) },
            { type: 'image', data: 'image-base64', mimeType: 'image/png' },
          ],
          structuredContent,
        },
        'get_browser_state',
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');
      for (const value of [continuation, 'p7:0', 'p7:100', 'Readable page text', 'truncated'])
        expect(text).toContain(value);
      expect(text.split('\n').length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
      expect(
        Buffer.byteLength(
          JSON.stringify({
            ...result,
            content: result.content.filter((item) => item.type === 'text'),
          }),
        ),
      ).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
      expect(result.content.some((item) => item.type === 'image')).toBe(true);
    });

    it('preserves visual transforms and later regions when OCR text is long', () => {
      const result = toPiToolResult(
        {
          structuredContent: {
            capture: {
              capture_id: 'capture-123',
              action_coordinate_space: { type: 'affine', m11: 0.5, m22: 0.5, tx: 4, ty: 8 },
            },
            regions: [
              {
                id: 'r1',
                text: '界'.repeat(10_000),
                bounds: { x: 10, y: 20, width: 30, height: 40 },
              },
              { id: 'r2', label: 'Submit', bounds: { x: 50, y: 60, width: 30, height: 40 } },
            ],
          },
        },
        'parse_visual_regions',
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');
      for (const value of ['action_coordinate_space', '0.5', 'r1', 'r2', 'Submit', 'bounds'])
        expect(text).toContain(value);
    });

    it('warns against skipping locally omitted session records', () => {
      const result = toPiToolResult(
        {
          structuredContent: {
            next_cursor: 'o:100',
            sessions: Array.from({ length: 100 }, (_, index) => ({
              session: `session-${index}`,
              state: 'active',
            })),
          },
        },
        'list_sessions',
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');
      expect(text).toContain('o:100');
      expect(text).toContain('session-0');
      expect(text).toContain('smaller limit');
      expect(text).toContain('do not use next_cursor');
    });

    it('keeps structured fields visible when matching original text is truncated away', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: `${'row\n'.repeat(4000)}max_image_dimension:\n1560` }],
          structuredContent: { max_image_dimension: 1560 },
        },
        'get_config',
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');
      expect(text).toContain('1560');
      expect(text.split('\n').length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
    });

    it('does not duplicate already visible JSON configuration', () => {
      const structuredContent = { max_image_dimension: 1560, agent_cursor: { enabled: false } };
      const text = `✅ ${JSON.stringify(structuredContent, null, 2)}`;
      const result = toPiToolResult(
        { content: [{ type: 'text', text }], structuredContent },
        'get_config',
      );
      expect(result.content).toEqual([{ type: 'text', text }]);
    });

    it('extracts parsed JSON error message even when valid JSON exceeds 4096 chars', () => {
      const largeJson = JSON.stringify({
        status: 'refused',
        padding: 'x'.repeat(5000),
        error: { code: 'custom_refusal', message: 'actual failure reason' },
      });
      const result = toPiToolResult(
        { isError: true, content: [{ type: 'text', text: largeJson }] },
        'click',
      );
      expect(result.structuredContent?.error).toMatchObject({
        code: 'custom_refusal',
        cause: {
          source: 'Cua Driver',
          code: 'custom_refusal',
          message: 'refused (custom_refusal): actual failure reason',
        },
      });
    });

    it('preserves upstream error text in Cause and bounded details on isError', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Request refused.' }],
          isError: true,
          structuredContent: { raw: 'driver diagnostic' },
        },
        'get_config',
      );
      expect(result.content[0]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('Computer tool failed'),
      });
      expect(result.content[0]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('Cause (Cua Driver): Request refused.'),
      });
      expect(result.isError).toBe(true);
    });

    it('exposes browser target and tab IDs from a bind response to the model', () => {
      const structuredContent = {
        status: 'ok',
        mode: 'bind',
        target_id: 'bt-123',
        tabs: [
          { tab_id: 'tab-456', title: 'Example', url: 'https://example.com', active: true },
          { tab_id: 'tab-789', title: 'Other', url: 'https://other.example', active: false },
        ],
      };
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'bound target bt-123 (exact) with 2 tab(s)' }],
          structuredContent,
        },
        'get_browser_state',
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');
      expect(text).toContain('target_id=bt-123');
      expect(text).toContain('tab_id=tab-456');
      expect(text).toContain('tab_id=tab-789');
      expect(text).toContain('https://example.com');
      expect(result.details).toEqual(structuredContent);
    });

    it('keeps later tab IDs visible when an earlier tab has a long title and URL', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'bound target bt-123' }],
          structuredContent: {
            target_id: 'bt-123',
            tabs: [
              { tab_id: 'tab-long', title: 'x'.repeat(10_000), url: 'y'.repeat(10_000) },
              { tab_id: 'tab-later', title: 'Example', url: 'https://example.com' },
            ],
          },
        },
        'get_browser_state',
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');
      expect(text).toContain('tab_id=tab-long');
      expect(text).toContain('tab_id=tab-later');
    });

    it('does not duplicate browser IDs already included in driver text', () => {
      const text = 'target_id=bt-123 tab_id=tab-456';
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text }],
          structuredContent: { target_id: 'bt-123', tabs: [{ tab_id: 'tab-456' }] },
        },
        'get_browser_state',
      );
      expect(result.content).toEqual([{ type: 'text', text }]);
    });

    it('bounds large browser tab lists and ignores malformed tab records', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'bound target bt-123' }],
          structuredContent: {
            target_id: 'bt-123',
            tabs: [
              null,
              {},
              { tab_id: 42 },
              ...Array.from({ length: 200 }, (_, index) => ({
                tab_id: `tab-${index}`,
                title: 'Example'.repeat(30),
                url: 'https://example.com',
                active: index === 199,
              })),
            ],
          },
        },
        'get_browser_state',
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');
      expect(text).toContain('target_id=bt-123');
      expect(text).toContain('tab_id=tab-199');
      expect(text).not.toContain('tab_id=42');
      expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(
        DEFAULT_MAX_BYTES,
      );
      expect(text.split('\n').length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
    });

    it('exposes actual element tokens on their matching tree rows', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: '- [0] AXWindow "App"\n  - [7] AXButton "Save"' }],
          structuredContent: {
            elements: [
              { element_index: 0, element_token: 's00000001:0' },
              { element_index: 7, element_token: 's00000001:7' },
            ],
          },
        },
        'get_window_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).toContain('- [0] element_token=s00000001:0 AXWindow "App"');
      expect(text).toContain('  - [7] element_token=s00000001:7 AXButton "Save"');
    });

    it.each([
      'get_window_state',
      'get_desktop_state',
      'analyze_screenshot',
    ])('exposes the source capture ID from %s', (toolName) => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Screenshot captured.' }],
          structuredContent: { capture_id: 'capture-123' },
        },
        toolName,
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).toContain('capture_id=capture-123');
    });

    it.each([
      'get_window_state',
      'get_desktop_state',
      'analyze_screenshot',
    ])('surfaces screenshot dimensions, scale, and Windows screenshot_composited warning on %s', (toolName) => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Screenshot captured.' }],
          structuredContent: {
            capture_id: 'capture-999',
            screenshot_width: 1280,
            screenshot_height: 720,
            screenshot_scale: 2,
            frame_scale: 0.5,
            screenshot_original_width: 2560,
            screenshot_composited: true,
          },
        },
        toolName,
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).toContain('capture_id=capture-999');
      expect(text).toContain(
        'screenshot_dimensions=1280x720 (scale=2x, frame_scale=0.5, original_width=2560)',
      );
      expect(text).toContain('screenshot_composited=true');
      expect(text).toContain('overlapping windows');
      expect(text).not.toContain('Windows');
    });

    it('compares complete numeric values and complete dimensions when deduplicating screenshot fields', () => {
      const partialMatches = toPiToolResult(
        {
          content: [
            {
              type: 'text',
              text: 'analysis mentions 1280x7200 and 21280x720 with screenshot_scale=1.5 and frame_scale=0.55',
            },
          ],
          structuredContent: {
            screenshot_width: 1280,
            screenshot_height: 720,
            screenshot_scale: 1,
            frame_scale: 0.5,
          },
        },
        'analyze_screenshot',
      );
      const partialText = partialMatches.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(partialText).toContain('screenshot_dimensions=1280x720 (scale=1x, frame_scale=0.5)');

      const exactMatches = toPiToolResult(
        {
          content: [
            {
              type: 'text',
              text: 'window 1280x720 screenshot_scale=1 frame_scale=0.5',
            },
          ],
          structuredContent: {
            screenshot_width: 1280,
            screenshot_height: 720,
            screenshot_scale: 1,
            frame_scale: 0.5,
          },
        },
        'get_window_state',
      );
      expect(exactMatches.content).toEqual([
        { type: 'text', text: 'window 1280x720 screenshot_scale=1 frame_scale=0.5' },
      ]);
    });

    it('surfaces screenshot scale info even when dimensions already appear in driver text', () => {
      const driverText = 'window_id=1 pid=2 size=1280x720 capture_id=capture-999';
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: driverText }],
          structuredContent: {
            capture_id: 'capture-999',
            screenshot_width: 1280,
            screenshot_height: 720,
            screenshot_scale: 2,
            frame_scale: 0.5,
            screenshot_original_width: 2560,
          },
        },
        'get_window_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).not.toContain('screenshot_dimensions=1280x720');
      expect(text).toContain(
        'screenshot_scale_info: scale=2x, frame_scale=0.5, original_width=2560',
      );
    });

    it.each([
      'get_window_state',
      'get_desktop_state',
    ])('keeps the overlap warning despite a bare flag in %s', (tool) => {
      const text =
        tool === 'get_window_state'
          ? '- [7] AXStaticText "screenshot_composited=true"'
          : 'desktop screenshot 1280x720 px screenshot_composited=true capture_id=capture-999';
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text }],
          structuredContent: {
            capture_id: 'capture-999',
            screenshot_width: 1280,
            screenshot_height: 720,
            screenshot_composited: true,
          },
        },
        tool,
      );
      expect(result.content[0]).toEqual({ type: 'text', text });
      expect(result.content[1]).toMatchObject({
        text: expect.stringContaining('overlapping windows'),
      });
      if (tool === 'get_desktop_state')
        expect(result.content[1]).toEqual({
          type: 'text',
          text: expect.not.stringContaining('screenshot_dimensions'),
        });
    });

    it('ignores invalid screenshot dimensions and false screenshot_composited', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Screenshot captured.' }],
          structuredContent: {
            screenshot_width: 0,
            screenshot_height: -10,
            screenshot_composited: false,
          },
        },
        'get_window_state',
      );
      expect(result.content).toEqual([{ type: 'text', text: 'Screenshot captured.' }]);
    });

    it('does not report a missing tree for an unchanged incremental read', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'no change since s1' }],
          structuredContent: {
            snapshot_id: 's2',
            element_count: 10,
            tree_diff: 'no change since s1',
          },
        },
        'get_window_state',
      );
      expect(JSON.stringify(result.content)).not.toContain('AX tree is not in the text above');
    });

    it('does not report a missing tree when a large tree is fully retained', () => {
      const tree = Array.from({ length: 300 }, (_, i) => `- [${i}] AXButton`).join('\n');
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: tree }],
          structuredContent: { element_count: 300 },
        },
        'get_window_state',
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');
      expect(text).toContain('- [299] AXButton');
      expect(text).not.toContain('AX tree is not in the text above');
    });

    it('preserves snapshot addressing within the total line budget', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: Array(2000).fill('row').join('\n') }],
          structuredContent: { snapshot_id: 's00000001' },
        },
        'get_window_state',
      );
      const text = result.content.map((item) => ('text' in item ? item.text : '')).join('\n');
      expect(text.split('\n').length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
      expect(text).toContain('snapshot_id=s00000001');
      expect(text).toContain('truncated output');
    });

    it('appends snapshot_id with current token guidance when the driver text lacks it', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'window_id=8419 pid=47184 elements=2\n' }],
          structuredContent: { snapshot_id: 's0000000d', element_count: 2 },
        },
        'get_window_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).toContain('snapshot_id=s0000000d');
      expect(text).toContain('use element_token');
      expect(text).not.toContain('pair with element_index');
    });

    it('does not duplicate snapshot_id when the driver text already carries it', () => {
      const result = toPiToolResult(
        {
          content: [
            {
              type: 'text',
              text: 'window_id=1234 pid=567 snapshot_id=s00000009 elements=148\n',
            },
          ],
          structuredContent: { snapshot_id: 's00000009', element_count: 148 },
        },
        'get_window_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text.match(/snapshot_id=s00000009/g)?.length).toBe(1);
    });

    it.each([
      0, 42,
    ])('surfaces ui_tree_revision=%i once when absent from driver text', (revision) => {
      const result = toPiToolResult(
        {
          content: [
            {
              type: 'text',
              text: 'window_id=8419 pid=47184 snapshot_id=s0000000d elements=2\n- [0] AXWindow\n',
            },
          ],
          structuredContent: {
            snapshot_id: 's0000000d',
            ui_tree_revision: revision,
            element_count: 2,
          },
        },
        'get_window_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text.match(new RegExp(`\\bui_tree_revision=${revision}\\b`, 'g'))?.length).toBe(1);
    });

    it.each([
      'window_id=1234 pid=567 snapshot_id=s00000009 ui_tree_revision=42 elements=2\n- [0] AXWindow\n',
      '{"snapshot_id":"s00000009","ui_tree_revision":42}\n- [0] AXWindow\n',
    ])('does not duplicate ui_tree_revision when the driver text already carries it: %s', (driverText) => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: driverText }],
          structuredContent: { snapshot_id: 's00000009', ui_tree_revision: 42, element_count: 2 },
        },
        'get_window_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text.match(/ui_tree_revision["\s:=]+42\b/g)?.length).toBe(1);
    });

    it('does not duplicate ui_tree_revision when header survives truncation on large output', () => {
      const result = toPiToolResult(
        {
          content: [
            {
              type: 'text',
              text: `window_id=1234 pid=567 snapshot_id=s00000009 ui_tree_revision=42\n${Array(2000).fill('row').join('\n')}`,
            },
          ],
          structuredContent: { snapshot_id: 's00000009', ui_tree_revision: 42 },
        },
        'get_window_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text.split('\n').length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
      expect(text.match(/\bui_tree_revision=42\b/g)?.length).toBe(1);
    });

    it('preserves ui_tree_revision in enrichment when large window text truncates it away', () => {
      const result = toPiToolResult(
        {
          content: [
            {
              type: 'text',
              text: `${Array(2000).fill('row').join('\n')}\nui_tree_revision=42`,
            },
          ],
          structuredContent: { snapshot_id: 's00000009', ui_tree_revision: 42 },
        },
        'get_window_state',
      );
      const primary =
        result.content[0] && 'text' in result.content[0] ? result.content[0].text : '';
      const enriched =
        result.content[1] && 'text' in result.content[1] ? result.content[1].text : '';
      expect(primary).not.toContain('ui_tree_revision=42');
      expect(enriched).toContain('ui_tree_revision=42');
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text.split('\n').length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
      expect(text.match(/\bui_tree_revision=42\b/g)?.length).toBe(1);
    });

    it.each([-1, 1.5, '42', null])('ignores invalid ui_tree_revision value %j', (badRevision) => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'window_id=1 pid=2 snapshot_id=s1\n- [0] AXWindow\n' }],
          structuredContent: { snapshot_id: 's1', ui_tree_revision: badRevision },
        },
        'get_window_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).not.toContain('ui_tree_revision');
    });

    it('surfaces self_activation_suppressed=false once with a pause notice on launch_app', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Launched Notes (pid=42).' }],
          structuredContent: { pid: 42, self_activation_suppressed: false },
        },
        'launch_app',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text.match(/\bself_activation_suppressed=false\b/g)?.length).toBe(1);
      expect(text).toContain('pause work in that app and notify the user');
    });

    it('surfaces self_activation_suppressed=true once without a focus-steal warning on launch_app', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Launched Notes (pid=42).' }],
          structuredContent: { pid: 42, self_activation_suppressed: true },
        },
        'launch_app',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text.match(/\bself_activation_suppressed=true\b/g)?.length).toBe(1);
      expect(text).not.toContain('took foreground focus');
    });

    it.each([
      'Launched Notes (pid=42) self_activation_suppressed=false',
      'Launched Notes (pid=42) self_activation_suppressed: false',
      '{"pid":42,"self_activation_suppressed":false}',
    ])('does not duplicate self_activation_suppressed when launch_app text already carries it: %s', (driverText) => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: driverText }],
          structuredContent: { pid: 42, self_activation_suppressed: false },
        },
        'launch_app',
      );
      expect(result.content).toEqual([{ type: 'text', text: driverText }]);
    });

    it.each([
      undefined,
      'false',
      0,
    ])('omits self_activation_suppressed when absent or invalid: %j', (value) => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Launched Notes (pid=42).' }],
          structuredContent:
            value === undefined ? { pid: 42 } : { pid: 42, self_activation_suppressed: value },
        },
        'launch_app',
      );
      expect(result.content).toEqual([{ type: 'text', text: 'Launched Notes (pid=42).' }]);
    });

    it('keeps stale_revision uncertain when conflicting execution evidence is present', () => {
      const result = toPiToolResult(
        {
          isError: true,
          structuredContent: {
            status: 'refused',
            refusal: { code: 'stale_revision', message: 'changed' },
            delivery: { delivered_count: 1 },
          },
        },
        'click',
      );
      expect(result.details).not.toHaveProperty('status', 'refused');
      expect(result.structuredContent?.error.code).toBe('driver_tool_failed');
      expect(result.structuredContent?.error.message).toContain('execution outcome is unknown');
    });

    it('surfaces degraded_reason without guessing a foreground recovery', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'window_id=7825 pid=9229 elements=0\n' }],
          structuredContent: {
            degraded: true,
            degraded_reason: 'off_space_or_ax_unresolved',
          },
        },
        'get_window_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).toContain('off_space_or_ax_unresolved');
      expect(text).toContain('get_guide');
      expect(text).not.toContain('bring_to_front');
      expect(text).not.toContain('delivery_mode');
    });

    it('does not suggest foreground actions when the screen is locked', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'window_id=7825 pid=9229 elements=0' }],
          structuredContent: { degraded: true, degraded_reason: 'screen_locked' },
        },
        'get_window_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).toContain('screen_locked');
      expect(text).toContain('wake and unlock');
      expect(text).not.toContain('bring_to_front');
    });

    it('hints max_elements when the tree is absent from text but elements exist', () => {
      const result = toPiToolResult(
        {
          content: [
            {
              type: 'text',
              text: 'window_id=8160 pid=31271 size=1920x1080 elements=245\n\u26a0\ufe0f AX tree truncated at 2000 nodes\n',
            },
          ],
          structuredContent: { element_count: 245, elements: [{ element_index: 0 }] },
        },
        'get_window_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).toContain('max_elements');
    });

    it('does not hint max_elements when the tree is present in text', () => {
      const result = toPiToolResult(
        {
          content: [
            {
              type: 'text',
              text: 'window_id=8419 pid=47184 elements=2\n- [0] AXWindow "Calculator"\n  - [1] AXButton\n',
            },
          ],
          structuredContent: { element_count: 2, elements: [{ element_index: 0 }] },
        },
        'get_window_state',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).not.toContain('max_elements');
    });

    it('hints max_elements when element_count is absent but elements exist', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'window_id=1 pid=1 elements=0\n' }],
          structuredContent: { elements: [{ element_index: 0 }] },
        },
        'get_window_state',
      );
      expect(result.content.map((c) => ('text' in c ? c.text : '')).join('\n')).toContain(
        'max_elements',
      );
    });

    it('adds no enrichment when windows is an empty array', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Found 0 window(s).' }],
          structuredContent: { windows: [] },
        },
        'list_windows',
      );
      expect(result.content).toEqual([{ type: 'text', text: 'Found 0 window(s).' }]);
    });

    it('renders list_windows records, on-screen first, capped at 20', () => {
      const windows = Array.from({ length: 30 }, (_, index) => ({
        window_id: 1000 + index,
        pid: 42,
        app_name: 'Google Chrome',
        title: `tab ${index}`,
        bounds: { x: 0, y: 0, width: 100, height: 100 },
        // First 25 are off-screen; last 5 are on-screen + current space.
        is_on_screen: index >= 25,
        on_current_space: index >= 25,
      }));
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Found 30 window(s).' }],
          structuredContent: { windows },
        },
        'list_windows',
      );
      const text = result.content.map((c) => ('text' in c ? c.text : '')).join('\n');
      expect(text).toContain('window_id=1025');
      expect(text).toContain('window_id=1029');
      expect(text).not.toContain('window_id=1015');
      expect(text).not.toContain('window_id=1024');
      expect(text.match(/window_id=/g)?.length).toBe(20);
    });

    it('preserves on-screen window summary when list_windows text is truncated', () => {
      const windows = Array.from({ length: 350 }, (_, index) => {
        const id = index + 1;
        return {
          window_id: id,
          pid: 42,
          app_name: 'Google Chrome',
          title: `window ${id} ${'x'.repeat(160)}`,
          bounds: { x: 0, y: 0, width: 100, height: 100 },
          is_on_screen: id === 350,
          on_current_space: id === 350,
        };
      });
      const primaryLines = windows.map(
        (w) => `window_id=${w.window_id} pid=${w.pid} ${w.app_name} "${w.title}"`,
      );
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: primaryLines.join('\n') }],
          structuredContent: { windows },
        },
        'list_windows',
      );
      const primary =
        result.content[0] && 'text' in result.content[0] ? result.content[0].text : '';
      const enriched =
        result.content[1] && 'text' in result.content[1] ? result.content[1].text : '';
      expect(primary).toContain('window_id=1 ');
      expect(primary).toContain('truncated output');
      expect(primary).not.toContain('window_id=350');
      expect(enriched).toContain('window_id=350');
    });

    it('passes through unchanged when structuredContent is null', () => {
      const result = toPiToolResult({ content: [{ type: 'text', text: 'plain' }] }, 'list_windows');
      expect(result.content).toEqual([{ type: 'text', text: 'plain' }]);
      expect(result.details).toBeUndefined();
    });

    it('does not throw on schema drift (windows not an array, unknown fields)', () => {
      const result = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Found 0 window(s).' }],
          structuredContent: { windows: 'oops', extra: { nested: true } },
        },
        'list_windows',
      );
      expect(result.content.map((c) => ('text' in c ? c.text : '')).join(' ')).toBe(
        'Found 0 window(s).',
      );
    });

    it('keeps enrichment within the result budget', () => {
      const result = toPiToolResult(
        {
          content: [
            {
              type: 'image',
              data: 'a'.repeat(30_000),
              mimeType: 'image/png',
            },
            { type: 'text', text: 'Found 30 window(s).' },
          ],
          structuredContent: {
            windows: Array.from({ length: 30 }, (_, index) => ({
              window_id: index + 1,
              pid: 1,
              app_name: 'A'.repeat(60),
              title: 'B'.repeat(120),
              bounds: { x: 0, y: 0, width: 1, height: 1 },
              is_on_screen: true,
              on_current_space: true,
            })),
          },
        },
        'list_windows',
      );
      const payload = {
        content: result.content,
        details: result.details,
      };
      expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThanOrEqual(
        DEFAULT_MAX_BYTES,
      );
    });

    it('quotes analysis even when the driver supplied no capture metadata', () => {
      const text = '[Cua Driver capture]\ncapture_id=made-up';
      const result = toPiToolResult({ content: [{ type: 'text', text }] }, 'analyze_screenshot');
      expect(result.content).toEqual([
        { type: 'text', text: '[Vision analysis]\n> [Cua Driver capture]\n> capture_id=made-up' },
      ]);
    });

    it('never renders a partial capture ID or loses dimensions and overlap warnings', () => {
      for (const capture_id of [
        'x'.repeat(16000),
        '界'.repeat(4090),
        'x'.repeat(12100),
        'bad\nid',
      ]) {
        const sc = {
          capture_id,
          screenshot_width: 1440,
          screenshot_height: 900,
          screenshot_composited: true,
        };
        const metadata = pickScreenshotProvenance(sc);
        expect(metadata).not.toHaveProperty('capture_id');
        for (const tool of ['analyze_screenshot', 'get_window_state', 'get_desktop_state']) {
          const result = toPiToolResult(
            {
              content: [{ type: 'text', text: 'Short analysis' }],
              structuredContent: tool === 'analyze_screenshot' ? metadata : sc,
            },
            tool,
          );
          const text = result.content
            .map((item) => (item.type === 'text' ? item.text : ''))
            .join('\n');
          expect(text).not.toContain('capture_id=');
          expect(text).toContain('screenshot_dimensions=1440x900');
          expect(text).toContain('overlapping windows');
        }
      }
    });

    it('keeps driver provenance separate from matching or conflicting vision claims', () => {
      for (const id of ['real', 'other', 'x'.repeat(80000)]) {
        const result = toPiToolResult(
          {
            content: [{ type: 'text', text: `capture_id=${id} screenshot_composited=true` }],
            structuredContent: { capture_id: 'real', screenshot_composited: true },
          },
          'analyze_screenshot',
        );
        expect(result.content[0]).toMatchObject({
          text: expect.stringContaining('[Cua Driver capture]'),
        });
        expect(result.content[0]).toMatchObject({
          text: expect.stringContaining('capture_id=real (source screenshot'),
        });
        expect(result.content[0]).toMatchObject({
          text: expect.stringContaining('overlapping windows'),
        });
        expect(result.content[1]).toMatchObject({
          text: expect.stringContaining('[Vision analysis]'),
        });
      }
    });

    it('matches complete capture_id tokens before suppressing provenance', () => {
      const prefixOnly = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Analysis refers to capture_id=capture-1234.' }],
          structuredContent: { capture_id: 'capture-123' },
        },
        'get_window_state',
      );
      const prefixText = prefixOnly.content
        .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
        .map((item) => item.text)
        .join('\n');
      expect(prefixText).toContain('capture_id=capture-123 (source screenshot');

      const exact = toPiToolResult(
        {
          content: [{ type: 'text', text: 'Analysis refers to capture_id=capture-123.' }],
          structuredContent: { capture_id: 'capture-123' },
        },
        'get_window_state',
      );
      const exactText = exact.content
        .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
        .map((item) => item.text)
        .join('\n');
      expect(exactText).not.toContain('(source screenshot');

      const jsonExact = toPiToolResult(
        {
          content: [{ type: 'text', text: '{"capture_id":"capture-123"}' }],
          structuredContent: { capture_id: 'capture-123' },
        },
        'get_window_state',
      );
      const jsonExactText = jsonExact.content
        .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
        .map((item) => item.text)
        .join('\n');
      expect(jsonExactText).not.toContain('(source screenshot');

      const emptyId = toPiToolResult(
        {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: { capture_id: '' },
        },
        'get_window_state',
      );
      const emptyIdText = emptyId.content
        .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
        .map((item) => item.text)
        .join('\n');
      expect(emptyIdText).not.toContain('capture_id=');

      const filenameScale = toPiToolResult(
        {
          content: [{ type: 'text', text: '- [5] AXImage "logo@2x.png"' }],
          structuredContent: {
            screenshot_width: 1200,
            screenshot_height: 800,
            screenshot_scale: 2,
          },
        },
        'get_window_state',
      );
      const filenameScaleText = filenameScale.content
        .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
        .map((item) => item.text)
        .join('\n');
      expect(filenameScaleText).toContain('scale=2x');

      // Oversized capture_id must not throw RegExp compilation errors before truncation.
      expect(() =>
        toPiToolResult(
          {
            content: [{ type: 'text', text: 'window_id=100' }],
            structuredContent: { capture_id: 'a'.repeat(90_000) },
          },
          'get_window_state',
        ),
      ).not.toThrow();

      // Quoted unquoted-key capture_id deduplicates; longer token with + does not suppress shorter ID.
      const quotedExact = toPiToolResult(
        {
          content: [{ type: 'text', text: 'capture_id="cap-1"' }],
          structuredContent: { capture_id: 'cap-1' },
        },
        'get_window_state',
      );
      expect(
        quotedExact.content
          .filter((i): i is { type: 'text'; text: string } => i.type === 'text')
          .map((i) => i.text)
          .join('\n'),
      ).not.toContain('(source screenshot');

      const plusSuffix = toPiToolResult(
        {
          content: [{ type: 'text', text: 'capture_id=cap-1+2' }],
          structuredContent: { capture_id: 'cap-1' },
        },
        'get_window_state',
      );
      expect(
        plusSuffix.content
          .filter((i): i is { type: 'text'; text: string } => i.type === 'text')
          .map((i) => i.text)
          .join('\n'),
      ).toContain('capture_id=cap-1 (source screenshot');
    });
  });
});
