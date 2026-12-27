import { defineFacet } from '@earendil-works/pi-roam/v1';
import { requestForm } from '@earendil-works/pi-roam/v1/web';
import { Approval, Grant } from './plugin.ts';

export default defineFacet((_host, self) => {
  if (Grant) requestForm(self, Grant);
  if (Approval) requestForm(self, Approval);
});
