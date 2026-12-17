import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildPersistentAuditRecord,
  PersistentAuditError,
  redactSensitiveText,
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
      expect(
        rotated
          .trim()
          .split('\n')
          .every((line) => JSON.parse(line)),
      ).toBe(true);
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

  it('redacts authorization schemes and quoted, JSON, and escaped credential assignments', () => {
    const cases: Array<[string, string]> = [
      ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
      ['Authorization: Digest username="mufasa", response="digest-secret"', 'digest-secret'],
      ['Authorization: Token token-secret extra', 'token-secret'],
      ['Authorization: Basic basic-secret trailing', 'basic-secret'],
      ["pwd='single-secret'", 'single-secret'],
      ['api_key="double-secret"', 'double-secret'],
      ['"password":"json-secret"', 'json-secret'],
      ['\\"password\\":\\"escaped-json-secret\\"', 'escaped-json-secret'],
      ['password="nested \\"quoted-secret\\""', 'quoted-secret'],
      ["secret='it\\'s-single-quoted-secret'", 'single-quoted-secret'],
    ];
    for (const [input, secret] of cases) {
      const redacted = redactSensitiveText(input);
      expect(redacted, input).toContain('[REDACTED]');
      expect(redacted, input).not.toContain(secret);
    }
  });

  it('redacts credentials from decision reasons, risk reasons, and non-secret file targets', () => {
    const record = buildPersistentAuditRecord(
      auditEvent({
        toolName: 'read',
        decision: {
          kind: 'deny',
          reason: "Denied for Authorization: Basic reason-secret-123 pwd='reason-secret-456'",
        },
        risk: {
          level: 'high',
          reasons: ['Matched api_key="risk-secret-789" and "password":"risk-secret-000"'],
        },
        resources: [
          {
            kind: 'file',
            operation: 'read',
            target: `/tmp/report-pwd='target-secret-111'.txt?token=target-secret-222`,
            scope: 'workspace',
            sensitivity: 'normal',
          },
        ],
      }),
    );
    const serialized = JSON.stringify(record);
    for (const secret of [
      'reason-secret-123',
      'reason-secret-456',
      'risk-secret-789',
      'risk-secret-000',
      'target-secret-111',
      'target-secret-222',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain('[REDACTED]');
  });

  it('serializes multi-process rotation without losing retained complete JSON lines', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-security-audit-multi-'));
    const file = join(dir, 'audit.jsonl');
    const auditModuleUrl = pathToFileURL(new URL('../audit-log.ts', import.meta.url).pathname).href;
    const childScript = `
      import { writePersistentAuditEvent } from ${JSON.stringify(auditModuleUrl)};
      const filePath = process.env.AUDIT_TEST_FILE;
      const worker = Number(process.env.AUDIT_TEST_WORKER);
      const count = Number(process.env.AUDIT_TEST_COUNT);
      for (let index = 0; index < count; index += 1) {
        writePersistentAuditEvent(
          { filePath, maxBytes: 800, maxFiles: 100 },
          {
            evaluationId: 'eval-' + worker + '-' + index,
            decision: { kind: 'deny', reason: 'Denied' },
            resources: [],
            risk: { level: 'low', reasons: ['Low risk'] },
            matchedRuleIds: [],
            sessionId: 'session-' + worker,
            conversationId: 'session-' + worker,
            toolCallId: 'worker-' + worker + '-event-' + index,
            toolName: 'bash',
            createdAt: new Date().toISOString(),
          },
        );
      }
    `;
    const workerCount = 4;
    const eventsPerWorker = 10;
    try {
      await Promise.all(
        Array.from({ length: workerCount }, (_, worker) =>
          runChild(process.execPath, ['--input-type=module', '-e', childScript], {
            ...process.env,
            AUDIT_TEST_FILE: file,
            AUDIT_TEST_WORKER: String(worker),
            AUDIT_TEST_COUNT: String(eventsPerWorker),
          }),
        ),
      );
      const retainedFiles = (await readdir(dir)).filter(
        (name) => name === 'audit.jsonl' || /^audit\.jsonl\.\d+$/.test(name),
      );
      const toolCallIds: string[] = [];
      for (const name of retainedFiles) {
        const content = await readFile(join(dir, name), 'utf8');
        expect(content.endsWith('\n'), name).toBe(true);
        for (const line of content.trim().split('\n')) {
          const parsed = JSON.parse(line) as { toolCallId: string };
          toolCallIds.push(parsed.toolCallId);
        }
      }
      expect(toolCallIds).toHaveLength(workerCount * eventsPerWorker);
      expect(new Set(toolCallIds).size).toBe(workerCount * eventsPerWorker);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when the cross-process lock is held and recovers after release', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-security-audit-lock-'));
    const file = join(dir, 'audit.jsonl');
    const lockPath = `${file}.lock`;
    try {
      await writeFile(
        lockPath,
        JSON.stringify({ pid: process.pid, token: 'held-lock', createdAt: Date.now() }),
        { mode: 0o600 },
      );
      expect(() =>
        writePersistentAuditEvent(
          { filePath: file, maxBytes: 1000, maxFiles: 2, lockTimeoutMs: 60 },
          auditEvent(),
        ),
      ).toThrow(PersistentAuditError);
      await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      await rm(lockPath, { force: true });
      writePersistentAuditEvent(
        { filePath: file, maxBytes: 1000, maxFiles: 2, lockTimeoutMs: 100 },
        auditEvent({ toolCallId: 'after-lock' }),
      );
      const lines = (await readFile(file, 'utf8')).trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ toolCallId: 'after-lock' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('recovers a stale lock left by a dead process before appending', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-security-audit-stale-'));
    const file = join(dir, 'audit.jsonl');
    try {
      await writeFile(
        `${file}.lock`,
        JSON.stringify({ pid: 999999999, token: 'dead-lock', createdAt: 0 }),
        { mode: 0o600 },
      );
      writePersistentAuditEvent(
        { filePath: file, maxBytes: 1000, maxFiles: 2 },
        auditEvent({ toolCallId: 'after-stale' }),
      );
      const lines = (await readFile(file, 'utf8')).trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ toolCallId: 'after-stale' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function runChild(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Child worker exited with code ${code}: ${stderr}`));
      }
    });
  });
}
