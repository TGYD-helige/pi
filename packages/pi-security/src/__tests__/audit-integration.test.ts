import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext, ToolCallEvent } from '@earendil-works/pi-coding-agent';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import piSecurityExtension from '../extension.js';

const { loadPolicies, settings } = vi.hoisted(() => ({ loadPolicies: vi.fn(), settings: vi.fn() }));
vi.mock('@amaster.ai/pi-shared/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@amaster.ai/pi-shared/settings')>()),
  loadPiSettings: settings,
  loadPiSettingsAsync: settings,
}));
vi.mock('../policy-loader.js', () => ({ loadFilePoliciesAsync: loadPolicies }));

type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown>;
type Command = { handler: (args: string, ctx: ExtensionContext) => Promise<void> };

function auditConfig(auditFile: string, overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    profile: 'audit-test',
    security: {
      profiles: {
        'audit-test': {
          extends: 'full-access',
          rules: [
            {
              id: 'deny-read',
              priority: 300,
              tools: ['read'],
              decision: {
                kind: 'deny',
                reason: "Denied Authorization: Basic dXNlcjpwYXNz pwd='reason-secret-456'",
              },
            },
            {
              id: 'ask-write',
              priority: 300,
              tools: ['write'],
              decision: {
                kind: 'ask',
                reason: 'Approval needed api_key="ask-reason-secret-789"',
              },
            },
          ],
          defaultDecision: { kind: 'allow', reason: 'Allowed by audit test profile' },
        },
      },
    },
    auditFile,
    auditMaxBytes: 4096,
    auditMaxFiles: 2,
    ...overrides,
  };
}

function registerExtension() {
  const handlers: Record<string, Handler[]> = {};
  const commands = new Map<string, Command>();
  const pi = {
    on: vi.fn((event: string, handler: Handler) => {
      handlers[event] ??= [];
      handlers[event]?.push(handler);
    }),
    registerCommand: vi.fn((name: string, command: Command) => {
      commands.set(name, command);
    }),
    registerTool: vi.fn(),
  };
  piSecurityExtension(pi as never);
  return { pi, handlers, commands };
}

function createTrustedContext(
  cwd: string,
  options: {
    select?: ReturnType<typeof vi.fn>;
    sessionId?: string;
  } = {},
): ExtensionContext {
  return {
    cwd,
    hasUI: true,
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => options.sessionId ?? 'session-a' },
    model: { provider: 'test', id: 'test-model' },
    ui: {
      select: options.select ?? vi.fn(async () => 'Allow once'),
      confirm: vi.fn(async () => true),
      notify: vi.fn(),
      setStatus: vi.fn(),
    },
  } as unknown as ExtensionContext;
}

function toolEvent(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
): ToolCallEvent {
  return { type: 'tool_call', toolCallId, toolName, input } as ToolCallEvent;
}

async function readRecords(file: string): Promise<Array<Record<string, unknown>>> {
  const content = await readFile(file, 'utf8');
  return content
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(() => {
  loadPolicies.mockReset().mockResolvedValue({});
  settings.mockReset().mockReturnValue({});
});

describe('persistent audit extension integration', () => {
  it('writes exactly one JSONL line for allow, deny, and resolved ask with 0600 and redaction', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-security-audit-ext-'));
    try {
      const file = join(dir, 'nested', 'audit.jsonl');
      settings.mockReturnValue(auditConfig(file));
      const { handlers, commands } = registerExtension();
      const select = vi.fn(async () => 'Allow once');
      const ctx = createTrustedContext(dir, { select });
      await handlers.session_start![0]!({}, ctx);

      await expect(
        handlers.tool_call![0]!(toolEvent('allow-1', 'ls', { path: 'notes.txt' }), ctx),
      ).resolves.toBeUndefined();
      await expect(
        handlers.tool_call![0]!(
          toolEvent('ask-1', 'write', { path: 'approval.txt', content: 'hello' }),
          ctx,
        ),
      ).resolves.toBeUndefined();
      expect(select).toHaveBeenCalledOnce();
      const denyResult = (await handlers.tool_call![0]!(
        toolEvent('deny-1', 'read', { path: "notes-pwd='file-target-987xyz'.txt" }),
        ctx,
      )) as { block?: boolean; reason?: string } | undefined;
      expect(denyResult?.block).toBe(true);

      const records = await readRecords(file);
      expect(records).toHaveLength(3);
      expect(records[0]).toMatchObject({
        toolCallId: 'allow-1',
        decision: { kind: 'allow' },
      });
      expect(records[1]).toMatchObject({
        toolCallId: 'ask-1',
        decision: { kind: 'allow' },
        matchedRuleIds: ['ask-write'],
      });
      expect(records[2]).toMatchObject({
        toolCallId: 'deny-1',
        decision: { kind: 'deny' },
        matchedRuleIds: ['deny-read'],
      });

      const serialized = JSON.stringify(records);
      for (const secret of ['reason-secret-456', 'ask-reason-secret-789', 'file-target-987xyz']) {
        expect(serialized).not.toContain(secret);
      }
      expect(serialized).toContain('[REDACTED]');
      const askRecord = records[1] as {
        decision: { reason?: string };
      };
      expect(askRecord.decision.reason).toContain('Approved by user');
      expect(askRecord.decision.reason).toContain('[REDACTED]');
      const denyResource = (records[2] as { resources?: Array<{ target?: string }> })
        .resources?.[0];
      expect(String(denyResource?.target)).toContain('[REDACTED]');
      expect((await stat(file)).mode & 0o777).toBe(0o600);

      await commands.get('pi-security-status')!.handler('', ctx);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining('Persistent audit: enabled'),
        'info',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps persistent audit records across session_shutdown and session_start', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-security-audit-restart-'));
    try {
      const file = join(dir, 'audit.jsonl');
      settings.mockReturnValue(auditConfig(file));
      const first = registerExtension();
      const firstCtx = createTrustedContext(dir, { sessionId: 'session-a' });
      await first.handlers.session_start![0]!({}, firstCtx);
      await expect(
        first.handlers.tool_call![0]!(
          toolEvent('before-shutdown', 'ls', { path: 'notes.txt' }),
          firstCtx,
        ),
      ).resolves.toBeUndefined();
      await first.handlers.session_shutdown![0]!({}, firstCtx);
      expect(await readRecords(file)).toHaveLength(1);

      const second = registerExtension();
      const secondCtx = createTrustedContext(dir, { sessionId: 'session-a' });
      await second.handlers.session_start![0]!({}, secondCtx);
      expect(await readRecords(file)).toHaveLength(1);
      await expect(
        second.handlers.tool_call![0]!(
          toolEvent('after-restart', 'ls', { path: 'notes.txt' }),
          secondCtx,
        ),
      ).resolves.toBeUndefined();

      const records = await readRecords(file);
      expect(records.map((record) => record.toolCallId)).toEqual([
        'before-shutdown',
        'after-restart',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on an unwritable audit path and resumes logging after recovery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-security-audit-blocked-'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const blocker = join(dir, 'blocked');
      const file = join(blocker, 'audit.jsonl');
      await writeFile(blocker, 'not-a-directory', { mode: 0o600 });
      settings.mockReturnValue(auditConfig(file));
      const { handlers } = registerExtension();
      const ctx = createTrustedContext(dir);
      await handlers.session_start![0]!({}, ctx);

      const blocked = (await handlers.tool_call![0]!(
        toolEvent('blocked-tool', 'ls', { path: 'notes.txt' }),
        ctx,
      )) as { block?: boolean; reason?: string } | undefined;
      expect(blocked?.block).toBe(true);
      expect(blocked?.reason).toContain('Persistent security audit log could not be written');
      expect(blocked?.reason).not.toContain(blocker);

      const blockedBash = (await handlers.user_bash![0]!(
        { type: 'user_bash', command: 'echo hi', cwd: dir, excludeFromContext: false },
        ctx,
      )) as { result?: { output?: string; exitCode?: number } } | undefined;
      expect(blockedBash?.result?.exitCode).toBe(1);
      expect(blockedBash?.result?.output).toContain(
        'Persistent security audit log could not be written',
      );

      await unlink(blocker);
      await mkdir(blocker, { recursive: true, mode: 0o700 });
      await expect(
        handlers.tool_call![0]!(toolEvent('recovered-tool', 'ls', { path: 'notes.txt' }), ctx),
      ).resolves.toBeUndefined();
      const records = await readRecords(file);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ toolCallId: 'recovered-tool' });
    } finally {
      errors.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rotates persistent audit files through the extension chain while keeping valid JSON lines', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-security-audit-rotate-ext-'));
    try {
      const file = join(dir, 'audit.jsonl');
      settings.mockReturnValue(auditConfig(file, { auditMaxBytes: 500, auditMaxFiles: 2 }));
      const { handlers } = registerExtension();
      const ctx = createTrustedContext(dir);
      await handlers.session_start![0]!({}, ctx);
      for (let index = 0; index < 8; index += 1) {
        await expect(
          handlers.tool_call![0]!(
            toolEvent(`rotate-${index}`, 'ls', { path: `notes-${index}.txt` }),
            ctx,
          ),
        ).resolves.toBeUndefined();
      }
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      const retained = await Promise.all([
        readRecords(file),
        readRecords(`${file}.1`),
        readRecords(`${file}.2`),
      ]);
      expect(retained[1].length).toBeGreaterThan(0);
      expect(retained[2].length).toBeGreaterThan(0);
      await expect(readFile(`${file}.3`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
