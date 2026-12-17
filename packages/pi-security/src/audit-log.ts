import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import type { SecurityAuditEvent, SecurityResource } from './index.js';

export const PERSISTENT_AUDIT_SCHEMA_VERSION = 1;
export const DEFAULT_AUDIT_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_AUDIT_MAX_FILES = 3;
const DEFAULT_AUDIT_LOCK_TIMEOUT_MS = 5_000;
const AUDIT_LOCK_RETRY_MS = 5;
const AUDIT_LOCK_STALE_MS = 30_000;
const MAX_TARGET_LENGTH = 200;
const MAX_REASON_LENGTH = 500;

const SENSITIVE_ASSIGNMENT_RE =
  /(?:\\?["'])?(?:api[_-]?key|apiKey|access[_-]?token|accessToken|refresh[_-]?token|refreshToken|auth[_-]?token|id[_-]?token|client[_-]?secret|secret[_-]?key|authorization|token|secret|password|passwd|pwd|credential)(?:\\?["'])?\s*[:=]\s*/gi;

export type PersistentAuditConfig = {
  filePath?: string;
  maxBytes: number;
  maxFiles: number;
  /** Maximum time to wait for the cross-process audit lock. */
  lockTimeoutMs?: number;
  error?: string;
};

export class PersistentAuditError extends Error {
  constructor() {
    super('Persistent security audit log could not be written.');
    this.name = 'PersistentAuditError';
  }
}

type RedactedRange = {
  redactedStart: number;
  redactedEnd: number;
};

function isQuoteChar(value: string | undefined): value is '"' | "'" {
  return value === '"' || value === "'";
}

function findClosingQuote(
  text: string,
  from: number,
  quote: string,
  escapedOpening: boolean,
): number | undefined {
  for (let index = from; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\') {
      if (text[index + 1] === quote) {
        const after = text[index + 2];
        const closesSerializedValue =
          escapedOpening && (after === undefined || /[\s,;}\])]/.test(after));
        if (closesSerializedValue) {
          return index;
        }
        index += 1;
        continue;
      }
      continue;
    }
    if (char === quote) {
      return index;
    }
  }
  return undefined;
}

function scanSensitiveValue(text: string, start: number, isAuthorization: boolean): RedactedRange {
  const quotePos =
    text[start] === '\\' && isQuoteChar(text[start + 1])
      ? start + 1
      : isQuoteChar(text[start])
        ? start
        : -1;
  if (quotePos !== -1) {
    const quote = text[quotePos]!;
    const escapedOpening = quotePos !== start;
    const closeStart = findClosingQuote(text, quotePos + 1, quote, escapedOpening);
    return {
      redactedStart: quotePos + 1,
      redactedEnd: closeStart ?? text.length,
    };
  }
  if (isAuthorization) {
    let end = start;
    while (end < text.length && text[end] !== '\r' && text[end] !== '\n') {
      end += 1;
    }
    return { redactedStart: start, redactedEnd: end };
  }
  let end = start;
  while (end < text.length && !/[\s"',;&}]/.test(text[end]!)) {
    end += 1;
  }
  return { redactedStart: start, redactedEnd: end };
}

function redactAssignments(text: string): string {
  const pattern = new RegExp(SENSITIVE_ASSIGNMENT_RE.source, 'gi');
  let result = '';
  let cursor = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const matchStart = match.index;
    if (matchStart < cursor) {
      continue;
    }
    const key = match[0].replace(/[\\"'\s:=]/g, '').toLowerCase();
    const valueStart = matchStart + match[0].length;
    const range = scanSensitiveValue(text, valueStart, key === 'authorization');
    result += `${text.slice(cursor, range.redactedStart)}[REDACTED]`;
    cursor = range.redactedEnd;
    pattern.lastIndex = Math.max(pattern.lastIndex, cursor);
  }
  result += text.slice(cursor);
  return result;
}

export function redactSensitiveText(value: string): string {
  return redactAssignments(
    value
      .replace(
        /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
        '[REDACTED]',
      )
      .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi, '$1[REDACTED]')
      .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
      .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/g, '[REDACTED]')
      .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, '[REDACTED]')
      .replace(/\b(?:xox[baprs])-[A-Za-z0-9-]{8,}\b/g, '[REDACTED]')
      .replace(/(https?:\/\/[^\s/:@]+:)[^\s/@]+@/gi, '$1[REDACTED]@'),
  );
}

function boundText(value: string, maxLength: number): string {
  const redacted = redactSensitiveText(value);
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength - 3)}...` : redacted;
}

function sanitizeResource(resource: SecurityResource, toolName: string): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    kind: resource.kind,
    operation: resource.operation,
    scope: resource.scope,
    sensitivity: resource.sensitivity,
  };
  const omitTarget =
    resource.kind === 'shell' ||
    resource.sensitivity === 'secret' ||
    resource.sensitivity === 'credential' ||
    toolName === 'bash';
  if (!omitTarget && resource.target) {
    summary.target = boundText(resource.target, MAX_TARGET_LENGTH);
  }
  return summary;
}

export function buildPersistentAuditRecord(event: SecurityAuditEvent): Record<string, unknown> {
  const decision: Record<string, unknown> = { kind: event.decision.kind };
  if (event.decision.reason !== undefined) {
    decision.reason = boundText(event.decision.reason, MAX_REASON_LENGTH);
  }
  return {
    schemaVersion: PERSISTENT_AUDIT_SCHEMA_VERSION,
    createdAt: event.createdAt,
    sessionId: event.sessionId,
    conversationId: event.conversationId,
    ...(event.traceId ? { traceId: event.traceId } : {}),
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    decision,
    risk: {
      level: event.risk.level,
      reasons: event.risk.reasons.map((reason) => boundText(reason, MAX_REASON_LENGTH)),
    },
    matchedRuleIds: [...event.matchedRuleIds],
    ...(event.approvalId ? { approvalId: event.approvalId } : {}),
    resources: event.resources.map((resource) => sanitizeResource(resource, event.toolName)),
  };
}

export function writePersistentAuditEvent(
  config: PersistentAuditConfig,
  event: SecurityAuditEvent,
): void {
  if (config.error || !config.filePath) {
    throw new PersistentAuditError();
  }
  const record = buildPersistentAuditRecord(event);
  const buffer = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
  try {
    writeAuditBuffer(
      config.filePath,
      config.maxBytes,
      config.maxFiles,
      buffer,
      config.lockTimeoutMs,
    );
  } catch {
    throw new PersistentAuditError();
  }
}

function writeAuditBuffer(
  filePath: string,
  maxBytes: number,
  maxFiles: number,
  buffer: Buffer,
  timeoutMs = DEFAULT_AUDIT_LOCK_TIMEOUT_MS,
): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const lockTimeout =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? timeoutMs
      : DEFAULT_AUDIT_LOCK_TIMEOUT_MS;
  const lock = acquireAuditLock(filePath, lockTimeout);
  try {
    let currentSize = 0;
    try {
      currentSize = statSync(filePath).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    // Oversized single records are written complete without rotating in a loop.
    if (currentSize > 0 && buffer.length <= maxBytes && currentSize + buffer.length > maxBytes) {
      rotateAuditFiles(filePath, maxFiles);
    }
    const fd = openSync(filePath, 'a', 0o600);
    try {
      chmodSync(filePath, 0o600);
      let offset = 0;
      while (offset < buffer.length) {
        const written = writeSync(fd, buffer, offset, buffer.length - offset);
        if (written <= 0) {
          throw new Error('short audit write');
        }
        offset += written;
      }
    } finally {
      closeSync(fd);
    }
  } finally {
    releaseAuditLock(lock);
  }
}

type AuditLock = {
  path: string;
  token: string;
};

function acquireAuditLock(filePath: string, timeoutMs: number): AuditLock {
  const lockPath = `${filePath}.lock`;
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd: number | undefined;
    let created = false;
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      created = true;
      try {
        chmodSync(lockPath, 0o600);
        const owner = Buffer.from(
          JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }),
          'utf8',
        );
        let offset = 0;
        while (offset < owner.length) {
          const written = writeSync(fd, owner, offset, owner.length - offset);
          if (written <= 0) {
            throw new Error('short audit lock write');
          }
          offset += written;
        }
      } finally {
        closeSync(fd);
        fd = undefined;
      }
      return { path: lockPath, token };
    } catch (error) {
      if (fd !== undefined) {
        closeSync(fd);
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        if (created) {
          try {
            unlinkSync(lockPath);
          } catch {
            // Best-effort cleanup after a failed lock write.
          }
        }
        throw error;
      }
    }
    if (clearStaleAuditLock(lockPath)) {
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error('Audit log lock timed out.');
    }
    sleepSync(AUDIT_LOCK_RETRY_MS);
  }
}

function releaseAuditLock(lock: AuditLock): void {
  try {
    const parsed = JSON.parse(readFileSync(lock.path, 'utf8')) as { token?: unknown };
    if (parsed.token === lock.token) {
      unlinkSync(lock.path);
    }
  } catch {
    // Lock was already removed or is unreadable; the next writer will recover stale locks.
  }
}

function clearStaleAuditLock(lockPath: string): boolean {
  let raw: string;
  let mtimeMs: number;
  try {
    raw = readFileSync(lockPath, 'utf8');
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  let stale = false;
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown };
    const pid = parsed.pid;
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
      stale = !isProcessAlive(pid);
    } else {
      stale = Date.now() - mtimeMs > AUDIT_LOCK_STALE_MS;
    }
  } catch {
    stale = Date.now() - mtimeMs > AUDIT_LOCK_STALE_MS;
  }
  if (!stale) {
    return false;
  }
  try {
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleepSync(ms: number): void {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, ms);
}

function rotateAuditFiles(filePath: string, maxFiles: number): void {
  const directory = path.dirname(filePath);
  const base = path.basename(filePath);
  const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const numbered = new RegExp(`^${escapedBase}\\.(\\d+)$`);
  for (const name of readdirSync(directory)) {
    const match = name.match(numbered);
    if (match?.[1] && Number(match[1]) > maxFiles) {
      unlinkSync(path.join(directory, name));
    }
  }
  for (let index = maxFiles; index >= 2; index -= 1) {
    const from = `${filePath}.${index - 1}`;
    const to = `${filePath}.${index}`;
    if (existsSync(from)) {
      renameSync(from, to);
    }
  }
  renameSync(filePath, `${filePath}.1`);
}
