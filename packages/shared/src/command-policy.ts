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
function memoryOperation(args: string) {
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

export function parseSubcommand(args: string) {
  const [head, ...parts] = args.trim().split(/\s+/).filter(Boolean);
  return { subcommand: head?.toLowerCase() ?? 'status', rest: parts.join(' ') };
}
function mem0Operation(args: string) {
  const { subcommand: action, rest } = parseSubcommand(args);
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

const actions: Record<string, string> = {
  list: 'list',
  get: 'get',
  enable: 'update',
  disable: 'update',
  run: 'run_now',
  delete: 'delete',
};
function cronOperation(args: string) {
  const { subcommand: action, rest } = parseSubcommand(args);
  if (!Object.hasOwn(actions, action)) return;
  return {
    toolName: `scheduler_${actions[action]}`,
    input: {
      ...(action === 'list' ? {} : { taskId: rest }),
      ...(action === 'enable' || action === 'disable' ? { enabled: action === 'enable' } : {}),
    },
  };
}

export function parseIssueCommand(args: string) {
  return args.trim();
}
function issuesOperation(args: string) {
  const id = parseIssueCommand(args);
  return { toolName: id ? 'issue_get' : 'issue_list', input: { ...(id ? { id } : {}) } };
}

export function commandOperation(
  name: string,
  raw: unknown,
): { toolName: string; input: Record<string, string | boolean> } | undefined {
  const args = typeof raw === 'string' ? raw : '';
  switch (name) {
    case 'pi_memory__tools__memory':
      return memoryOperation(args);
    case 'pi_memory_mem0__tools__mem0':
      return mem0Operation(args);
    case 'pi_task_scheduler__tools__cron':
      return cronOperation(args);
    case 'pi_teamwork__tools__issues':
      return issuesOperation(args);
  }
}
