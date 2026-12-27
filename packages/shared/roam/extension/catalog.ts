import type { Tool } from './machine.ts';

// One harness advertises a single catalog for every Work machine. Keep shared
// instructions, but don't promise behavior specific to one machine's settings.
export function catalog(sessions: Iterable<{ tools: Tool[] }>) {
  const groups = new Map<string, { descriptions: Set<string>; variants: Map<string, Tool> }>();
  for (const session of sessions) {
    for (const tool of session.tools) {
      const group = groups.get(tool.name) ?? {
        descriptions: new Set<string>(),
        variants: new Map<string, Tool>(),
      };
      group.descriptions.add(tool.description);
      group.variants.set(JSON.stringify([tool.parameters, tool.outputSchema]), tool);
      groups.set(tool.name, group);
    }
  }
  const entries = new Map<string, Tool>();
  for (const [name, { descriptions, variants }] of groups) {
    const tools = [...variants.values()];
    const first = tools[0]!;
    let description = first.description;
    if (descriptions.size > 1) {
      const [base, ...others] = [...descriptions].sort().map((label) => new Set(label.split('\n')));
      const common = [...base!].filter((line) => others.every((lines) => lines.has(line)));
      description = [
        ...common,
        'Behavior depends on the selected Work machine and its settings.',
      ].join('\n');
    }
    entries.set(
      name,
      tools.length === 1
        ? { ...first, description }
        : {
            name,
            description,
            parameters: { type: 'object', anyOf: tools.map((tool) => tool.parameters) },
          },
    );
  }
  return entries;
}
