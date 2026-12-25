import { method, obj, plugin, Server, str } from '@earendil-works/pi-roam/v1';
export const studio = plugin('amaster.video-studio');
export const frame = studio.route('editor');
export const Editor = studio.remote('editor', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  state: {},
  methods: { open: method(obj({}), str()) },
});
