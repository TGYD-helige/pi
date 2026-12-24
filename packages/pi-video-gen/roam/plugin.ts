import { method, obj, plugin, Server, str } from '@earendil-works/pi-roam/v1';

export const videoStudioPlugin = plugin('amaster.video-studio');

export const StudioBridge = videoStudioPlugin.remote('bridge', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  state: {},
  methods: {
    getBoot: method(obj({}), str()),
    setWorkspace: method(obj({ cwd: str({ max: 1024 }) }), str()),
    request: method(
      obj({
        path: str({ max: 2048 }),
        method: str({ max: 8 }),
        body: str({ max: 1048576 }),
        expectedGen: str({ max: 32 }),
      }),
      str(),
    ),
  },
});
