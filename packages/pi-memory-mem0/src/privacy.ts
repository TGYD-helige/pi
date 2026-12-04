import { createHash } from 'node:crypto';
import path from 'node:path';
import { scanForThreats } from '@amaster.ai/pi-shared/threat-patterns';
import type { MemoryUserIdScope } from './types.js';

export { redactMemoryText } from '@amaster.ai/pi-shared/threat-patterns';

export function scopeMemoryUserId(
  baseUserId: string,
  cwd: string,
  scope: MemoryUserIdScope = 'project',
): string {
  if (scope === 'exact') return baseUserId;
  const project = createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12);
  return `${baseUserId}:project:${project}`;
}

export function formatRecalledMemory(text: string): string {
  const findings = scanForThreats(text, 'strict');
  if (findings.length > 0) {
    return `[BLOCKED UNTRUSTED MEMORY: ${findings.join(', ')}]`;
  }
  return `[UNTRUSTED MEMORY DATA] ${JSON.stringify(text)}`;
}
