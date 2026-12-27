export const command = 'pi_task_scheduler__tools__cron';

const actions: Record<string, string> = {
  list: 'list',
  get: 'get',
  enable: 'update',
  disable: 'update',
  run: 'run_now',
  delete: 'delete',
};
export function operation(
  args: string,
  parseSubcommand: (args: string) => { subcommand: string; rest: string },
) {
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
