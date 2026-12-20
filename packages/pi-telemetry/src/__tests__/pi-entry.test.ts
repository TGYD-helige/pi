import { beforeEach, describe, expect, it, vi } from 'vitest';

const { extensionCalls } = vi.hoisted(() => ({ extensionCalls: [] as unknown[][] }));
vi.mock('@earendil-works/pi-coding-agent', () => ({
  VERSION: '1.10.0',
  convertToLlm: (messages: unknown[]) => messages,
}));
vi.mock('../extension.js', () => ({
  default: (...args: unknown[]) => {
    extensionCalls.push(args);
  },
}));

import piEntry from '../pi-entry.js';

describe('pi-entry', () => {
  beforeEach(() => {
    extensionCalls.length = 0;
  });

  it('passes statically imported runtime values to the extension factory', () => {
    const pi = { on: () => {}, registerCommand: () => {} };
    piEntry(pi as any);
    expect(extensionCalls).toHaveLength(1);
    const [target, runtime] = extensionCalls[0] as unknown[];
    expect(target).toBe(pi);
    expect(runtime).toEqual({
      version: '1.10.0',
      convertToLlm: expect.any(Function),
    });
  });
});
