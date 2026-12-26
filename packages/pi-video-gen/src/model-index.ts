import type { BuiltInVideoModel } from './types.js';

export function createModelLookup<T extends Pick<BuiltInVideoModel, 'id' | 'aliases'>>(
  models: readonly T[],
) {
  const index = new Map<string, T>();
  for (const model of models) {
    // Some published aliases differ from their own ID only by case.
    const names = new Set([model.id, ...model.aliases].map(normalize));
    for (const name of names) {
      const existing = index.get(name);
      if (!name) throw new Error(`Empty video model name on "${model.id}"`);
      if (existing) {
        throw new Error(
          `Duplicate video model name "${name}" on "${existing.id}" and "${model.id}"`,
        );
      }
      index.set(name, model);
    }
  }
  return (idOrAlias: string) => index.get(normalize(idOrAlias));
}

function normalize(name: string): string {
  return name.trim().toLowerCase();
}
