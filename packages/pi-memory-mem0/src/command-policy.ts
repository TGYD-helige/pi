export const command = 'pi_memory_mem0__tools__mem0';

export function operation(
  args: string,
  parseSubcommand: (args: string) => { subcommand: string; rest: string },
) {
  const { subcommand, rest } = parseSubcommand(args);
  const action = subcommand === 'dedup-check' ? 'delete' : subcommand;
  if (action === 'status') return;
  return {
    toolName: 'mem0_memory',
    input: {
      action: action === 'profile' ? 'get_all' : action,
      ...(action === 'delete'
        ? { memory_id: rest }
        : action === 'add'
          ? { content: rest }
          : { query: rest }),
    },
  };
}
