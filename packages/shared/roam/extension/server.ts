import { defineFacet } from '@earendil-works/pi-roam/v1';
import { switchesValue } from '@earendil-works/pi-roam/v1/harness';
import { serveRequestTypes } from '@earendil-works/pi-roam/v1/server';
import { serveToolSwitches } from '@earendil-works/pi-roam/v1/server/harness';
import { Approval, extension, Grant, names, Tools } from './plugin.ts';

const switches = extension.thingValue(Tools, 'switches', switchesValue(names));
export default defineFacet((host, self) => {
  const requests = [Approval, Grant].filter((type) => type !== undefined);
  if (requests.length) serveRequestTypes(self, requests);
  serveToolSwitches(host, Tools, names, switches);
});
