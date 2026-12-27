import { method, obj, plugin, Server, str } from '@earendil-works/pi-roam/v1';
import { toolSwitches } from '@earendil-works/pi-roam/v1/harness';
import * as mediaTools from './media-tools.ts';
export const studio = plugin('pi-image-gen');
export const frame = studio.route('editor');
export const Editor = studio.remote('editor', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  state: {},
  methods: { open: method(obj({}), str()) },
});
export const names = [mediaTools.image_generate.name, 'image_gen'] as const;
export const Tools = studio.thing('tools', toolSwitches(names, 'Image Studio'));
