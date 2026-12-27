export const capacity = 16;
type Owner = {
  retry?: ReturnType<typeof setTimeout>;
  running: boolean;
  feature: { busy: boolean; retained: boolean };
};
export function idleKey(sessions: ReadonlyMap<string, Owner>): string | undefined {
  for (const [key, owner] of sessions) {
    if (!owner.retry && !owner.running && !owner.feature.busy && !owner.feature.retained)
      return key;
  }
  return undefined;
}
