import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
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
const MAX_TARGET_LENGTH = 200;
const MAX_REASON_LENGTH = 500;

export type PersistentAuditConfig = {
  filePath?: string;
  maxBytes: number;
  maxFiles: number;
  error?: string;
};

export class PersistentAuditError extends Error {
  constructor() {
    super('Persistent security audit log could not be written.');
    this.name = 'PersistentAuditError';
  }
}

export function redactSensitiveText(value: string): string {
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED]')
    .replace(/\b(Authorization\s*[:=]\s*)(?:Bearer\s+)?[^\s"',;]+/gi, '$1[REDACTED]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi, '$1[REDACTED]')
    .replace(
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd|credential)\s*[:=]\s*)[^\s"',;&]+/gi,
      '$1[REDACTED]',
    )
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/g, '[REDACTED]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, '[REDACTED]')
    .replace(/\b(?:xox[baprs])-[A-Za-z0-9-]{8,}\b/g, '[REDACTED]')
    .replace(/(https?:\/\/[^\s/:@]+:)[^\s/@]+@/gi, '$1[REDACTED]@');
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
    writeAuditBuffer(config.filePath, config.maxBytes, config.maxFiles, buffer);
  } catch {
    throw new PersistentAuditError();
  }
}

function writeAuditBuffer(
  filePath: string,
  maxBytes: number,
  maxFiles: number,
  buffer: Buffer,
): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  let currentSize = 0;
  try {
    currentSize = statSync(filePath).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  // Oversized single records are written complete without rotating in a loop.
  if (
    currentSize > 0 &&
    buffer.length <= maxBytes &&
    currentSize + buffer.length > maxBytes
  ) {
    rotateAuditFiles(filePath, maxFiles);
  }
  const fd = openSync(filePath, 'a', 0o600);
  try {
    chmodSync(filePath, 0o600);
    const written = writeSync(fd, buffer);
    if (written !== buffer.length) {
      throw new Error('short audit write');
    }
  } finally {
    closeSync(fd);
  }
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
