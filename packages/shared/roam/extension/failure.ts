import { agentToolErrorResult } from './agent-error.ts';

export function failureResult(text: string, command = false) {
  const match = /^\[([a-z0-9_]+)\]\s+(.+)$/is.exec(text);
  if (match) {
    // Commands and thrown errors cross a text-only boundary. Restore the
    // optional lines produced by agentToolErrorResult before bounding them.
    const lines = match[2]!.split('\n');
    const recovery =
      lines.at(-1)?.startsWith('Recovery: ') && lines.length > 1
        ? lines.pop()!.slice('Recovery: '.length)
        : undefined;
    const cause = lines.length === 2 ? /^Cause(?: \((.+)\))?: (.+)$/.exec(lines[1]!) : null;
    return agentToolErrorResult({
      code: match[1]!,
      message: cause ? lines[0]! : lines.join('\n'),
      ...(cause
        ? { cause: { ...(cause[1] ? { source: cause[1] } : {}), message: cause[2]! } }
        : {}),
      ...(recovery ? { recovery } : {}),
    });
  }
  return command
    ? agentToolErrorResult({
        code: 'command_failed',
        message: 'The command reported a failure.',
        cause: { source: 'command', message: text },
      })
    : agentToolErrorResult({
        code: 'extension_failed',
        message: 'Execution could not be confirmed.',
        cause: { message: text },
      });
}
