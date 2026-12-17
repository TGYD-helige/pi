import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildPersistentAuditRecord,
  PersistentAuditError,
  writePersistentAuditEvent,
} from '../audit-log.js';
import type { SecurityAuditEvent } from '../index.js';

function auditEvent(overrides: Partial<SecurityAuditEvent> = {}): SecurityAuditEvent {
  return {
    evaluationId: 'eval-1',
    decision: { kind: 'deny', reason: 'Denied for Authorization: Bearer audit-secret-123' },
    resources: [
      {
        kind: 'shell',
        operation: 'execute',
        target: 'curl -H "Authorization: Bearer audit-secret-123" https://example.com',
        scope: 'workspace',
        sensitivity: 'normal',
      },
    ],
    risk: { level: 'high', reasons: ['External network access'] },
    matchedRuleIds: ['rule-1'],
    sessionId: 'session-1',
    conversationId: 'session-1',
    traceId: 'trace-1',
    toolCallId: 'call-1',
    toolName: 'bash',
    createdAt: '2026-12-17T00:00:00.000Z',
    ...overrides,
  };
}

describe('persistent security audit log', () => {
  it('redacts credentials and omits raw shell/secret targets', () => {
    const record = buildPersistentAuditRecord(
      auditEvent({
        resources: [
          {
            kind: 'shell',
            operation: 'execute',
            target: 'curl -H "Authorization: Bearer audit-secret-123"',
            scope: 'workspace',
            sensitivity: 'normal',
          },
          {
            kind: 'file',
            operation: 'read',
            target: '/home/me/.env',
            scope: 'home',
            sensitivity: 'secret',
          },
          {
            kind: 'network',
            operation: 'connect',
            target: `https://example.com/?token=audit-secret-123&q=${'x'.repeat(300)}`,
            scope: 'external',
            sensitivity: 'normal',
          },
        ],
        toolName: 'bash',
      }),
    );
    const json = JSON.stringify(record);
    expect(json).not.toContain('audit-secret-123');
    expect(json).not.toContain('curl -H');
    expect(json).not.toContain('/home/me/.env');
    expect(record.decision).toMatchObject({ kind: 'deny' });
    expect((record.decision as { reason: string }).reason).not.toContain('audit-secret-123');

    const nonBash = buildPersistentAuditRecord(
      auditEvent({
        toolName: 'read',
        resources: [
          {
            kind: 'file',
            operation: 'read',
            target: `https://user:pass@example.com/${'x'.repeat(300)}?api_key=audit-secret-123`,
            scope: 'external',
            sensitivity: 'normal',
          },
        ],
      }),
    );
    const resource = (nonBash.resources as Array<Record<string, unknown>>)[0]!;
    expect(String(resource.target).length).toBeLessThanOrEqual(200);
    expect(String(resource.target)).not.toContain('audit-secret-123');
    expect(String(resource.target)).not.toContain('pass');
  });

  it('creates mode 0600 files, appends JSONL, rotates and keeps complete lines', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-security-audit-'));
    try {
      const file = join(dir, 'nested', 'audit.jsonl');
      const config = { filePath: file, maxBytes: 900, maxFiles: 2 };
      for (let index = 0; index < 8; index += 1) {
        writePersistentAuditEvent(config, auditEvent({ toolCallId: `call-${index}` }));
      }
      const current = await readFile(file, 'utf8');
      expect(current.endsWith('\n')).toBe(true);
      const lines = current.trim().split('\n');
      for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
      expect((await stat(file)).mode & 0o777).toBe(0o600);

      const rotated = await readFile(`${file}.1`, 'utf8');
      expect(rotated.trim().split('\n').every((line) => JSON.parse(line))).toBe(true);
      expect(typeof (await readFile(`${file}.2`, 'utf8'))).toBe('string');
      await expect(readFile(`${file}.3`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

      // A single oversized record is still written as one complete JSON line.
      const oversizedConfig = { filePath: file, maxBytes: 10, maxFiles: 2 };
      writePersistentAuditEvent(oversizedConfig, auditEvent({ toolCallId: 'oversized' }));
      const after = await readFile(file, 'utf8');
      const last = after.trim().split('\n').at(-1)!;
      expect(JSON.parse(last)).toMatchObject({ toolCallId: 'oversized' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails closed for invalid or unwritable configuration', async () => {
    expect(() =>
      writePersistentAuditEvent(
        { maxBytes: 1000, maxFiles: 2, error: 'auditFile must be absolute.' },
        auditEvent(),
      ),
    ).toThrow(PersistentAuditError);

    const dir = await mkdtemp(join(tmpdir(), 'pi-security-audit-fail-'));
    try {
      const blocker = join(dir, 'not-a-directory');
      await writeFile(blocker, 'x', { mode: 0o600 });
      expect(() =>
        writePersistentAuditEvent(
          { filePath: join(blocker, 'audit.jsonl'), maxBytes: 1000, maxFiles: 2 },
          auditEvent(),
        ),
      ).toThrow(PersistentAuditError);
      expect(await readFile(blocker, 'utf8')).toBe('x');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
