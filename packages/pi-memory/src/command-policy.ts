export const command = 'pi_memory__tools__memory';

// The CLI parser and the Work authorization check must interpret the same arguments.
export function parseMemoryCommand(args: string) {
  const [head, ...parts] = args.trim().split(/\s+/).filter(Boolean);
  const subcommand = head?.toLowerCase() ?? 'status';
  const first = subcommand === 'read' ? parts.join(' ') : parts[0];
  const target = first === 'user' ? 'user' : 'memory';
  const content = (first === 'user' || first === 'memory' ? parts.slice(1) : parts).join(' ');
  const [oldText = '', newContent = ''] = content.split('->').map((s) => s.trim());
  return { subcommand, target, content, oldText, newContent } as const;
}
export function operation(args: string) {
  const { subcommand, target, content, oldText, newContent } = parseMemoryCommand(args);
  if (!['read', 'add', 'remove', 'replace'].includes(subcommand)) return;
  return {
    toolName: `memory_${subcommand}`,
    input: {
      target,
      ...(subcommand === 'add'
        ? { content }
        : subcommand === 'replace'
          ? { oldText, newContent }
          : subcommand === 'remove'
            ? { oldText: content }
            : {}),
    },
  };
}
