import { afterEach, describe, expect, it } from 'vitest';
import { DevToolsClient } from '../devtools-client.js';
import { browserPreparationBlocked } from '../preparation-blocked.js';
import { BrowserSessionError, sessionRefusalResult } from '../session-control.js';

describe('browserPreparationBlocked', () => {
  const originalBlockedCode = process.env.MIRRORX_BROWSER_PREPARATION_BLOCKED_CODE;

  afterEach(() => {
    if (originalBlockedCode === undefined) {
      delete process.env.MIRRORX_BROWSER_PREPARATION_BLOCKED_CODE;
    } else {
      process.env.MIRRORX_BROWSER_PREPARATION_BLOCKED_CODE = originalBlockedCode;
    }
  });

  it('returns no blocker when the host did not mark browser preparation blocked', () => {
    expect(browserPreparationBlocked({})).toBeUndefined();
  });

  it('surfaces browser_profile_busy with the recovery action', () => {
    const blocked = browserPreparationBlocked({
      MIRRORX_BROWSER_PREPARATION_BLOCKED_CODE: 'browser_profile_busy',
    });
    expect(blocked?.code).toBe('browser_profile_busy');
    expect(blocked?.message).toContain('browser_profile_busy');
    expect(blocked?.message).toContain('start a new run');
  });

  it('maps unknown safe blocker values to a bounded generic code', () => {
    const blocked = browserPreparationBlocked({
      MIRRORX_BROWSER_PREPARATION_BLOCKED_CODE: 'browser_worker_lost',
    });
    expect(blocked?.code).toBe('browser_preparation_blocked');
    expect(blocked?.message).toContain('browser_worker_lost');
  });

  it('does not echo an unsafe blocker value', () => {
    const blocked = browserPreparationBlocked({
      MIRRORX_BROWSER_PREPARATION_BLOCKED_CODE: 'bad value\nsecret',
    });
    expect(blocked?.code).toBe('browser_preparation_blocked');
    expect(blocked?.message).not.toContain('secret');
  });

  it('fails fast in DevToolsClient.ensureReady and callTool with a refusal code before connecting', async () => {
    process.env.MIRRORX_BROWSER_PREPARATION_BLOCKED_CODE = 'browser_profile_busy';
    const client = new DevToolsClient({ wsEndpoint: 'ws://127.0.0.1:9222/unavailable' });

    await expect(client.ensureReady()).rejects.toMatchObject({
      name: 'BrowserSessionError',
      code: 'browser_profile_busy',
    });

    let caught: unknown;
    try {
      await client.callTool('list_pages', {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BrowserSessionError);
    expect((caught as BrowserSessionError).code).toBe('browser_profile_busy');
    const refusal = sessionRefusalResult(caught);
    expect(refusal?.isError).toBe(true);
    expect(refusal?.content[0]?.text).toContain('[browser_profile_busy]');
    expect(refusal?.structuredContent?.error?.code).toBe('browser_profile_busy');
  });
});
