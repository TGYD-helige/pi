export const command = 'pi_teamwork__tools__issues';

export function parseIssueCommand(args: string) {
  return args.trim();
}
export function operation(args: string) {
  const id = parseIssueCommand(args);
  return { toolName: id ? 'issue_get' : 'issue_list', input: { ...(id ? { id } : {}) } };
}
