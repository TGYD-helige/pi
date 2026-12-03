import { describe, expect, it } from 'vitest';
import { sessionToolResult } from '../session-control.js';

describe('sessionToolResult error classification', () => {
  it('keeps a session deadline distinct from a lost connection and preserves upstream cause', async () => {
    const result = await sessionToolResult('retain', async () => {
      throw new DOMException('worker deadline exceeded', 'TimeoutError');
    });
    expect(result).toHaveProperty('structuredContent.errorCategory', 'timeout');
    expect(result).toHaveProperty('structuredContent.cause', 'worker deadline exceeded');
    expect(result.content[0]!.text).toContain('timed out');
  });
});
