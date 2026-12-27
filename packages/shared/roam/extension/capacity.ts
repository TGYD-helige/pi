export const capacity = 16;
type Owner = { running: boolean; feature: { busy: boolean; retained: boolean } };
export function idleKey(sessions: ReadonlyMap<string, Owner>): string | undefined {
  for (const [key, owner] of sessions) {
    if (!owner.running && !owner.feature.busy && !owner.feature.retained) return key;
  }
  return undefined;
}
