export function parseSubcommand(args: string) {
  const [head, ...parts] = args.trim().split(/\s+/).filter(Boolean);
  return { subcommand: head?.toLowerCase() ?? 'status', rest: parts.join(' ') };
}

type Operation = { toolName: string; input: Record<string, string | boolean> };
type Policy = {
  command: string;
  operation(args: string, parse: typeof parseSubcommand): Operation | undefined;
};

export function commandPolicy(policies: Policy[]) {
  return (name: string, raw: unknown) =>
    policies
      .find((policy) => policy.command === name)
      ?.operation(typeof raw === 'string' ? raw : '', parseSubcommand);
}
