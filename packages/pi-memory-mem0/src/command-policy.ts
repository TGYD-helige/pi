export const command = 'pi_memory_mem0__tools__mem0';

// This file is also packed into pi-security. Keep parsing self-contained so
// authorization sees the same ID, content and filters as the command handler.
export function inspectionInput(args: string, subcommand: string) {
  const action = subcommand === 'profile' ? 'get_all' : subcommand;
  if (
    !['list', 'get_all', 'stats', 'duplicates', 'get', 'history', 'update', 'search'].includes(
      action,
    )
  )
    return;
  const rest = args.trim().replace(/^\S+\s*/, '');
  if (action === 'get') return { action, memory_id: rest };
  const id = rest.split(/\s+/, 1)[0] ?? '';
  const tail = rest.slice(id.length).trim();
  if (action === 'update') return { action, memory_id: id, content: tail };
  if (action === 'search' && id !== '--json') return { action, query: rest };
  const raw = action === 'history' || action === 'search' ? tail : rest;
  let json: Record<string, unknown> = {};
  if (raw) {
    const value: unknown = JSON.parse(raw);
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      'action' in value ||
      'memory_id' in value
    )
      throw new Error('Invalid options');
    json = value as Record<string, unknown>;
  }
  return { ...json, action, ...(action === 'history' ? { memory_id: id } : {}) };
}

export function operation(
  args: string,
  parseSubcommand: (args: string) => { subcommand: string; rest: string },
) {
  const { subcommand, rest } = parseSubcommand(args);
  const action = subcommand === 'dedup-check' ? 'delete' : subcommand;
  if (action === 'status') return;
  try {
    const input = inspectionInput(args, subcommand);
    if (input) return { toolName: 'mem0_memory', input };
  } catch {
    // The handler refuses malformed options before any provider call.
    return;
  }
  return {
    toolName: 'mem0_memory',
    input: {
      action,
      ...(action === 'delete'
        ? { memory_id: rest }
        : action === 'add'
          ? { content: rest }
          : { query: rest }),
    },
  };
}
