import { obj, plugin } from '@earendil-works/pi-roam/v1';
import { Machine } from '@earendil-works/pi-roam/v1/environments';
export const fixture = plugin('fixture-machine');
export const Target = fixture.thing('target', {
  implements: Machine,
  version: 1,
  seed: { name: 'Fixture', input: {} },
  input: obj({}),
  ticks: {},
});
