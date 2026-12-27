import { admin, bool, obj, oneOf, plugin, str } from '@earendil-works/pi-roam/v1';
import { toolSwitches } from '@earendil-works/pi-roam/v1/harness';
import { id, profile } from './identity.ts';

export const extension = plugin(id);
export const names = ['enabled'] as const;
export const Tools = extension.thing('tools', toolSwitches(names, id));

const approval = {
  version: 1,
  input: obj({ prompt: str({ max: 20000 }) }),
  answeredBy: { atLeast: admin },
  raisedBy: 'agents',
  workerRaise: true,
  notice: false,
  lasts: 300000,
  title: 'Approve action',
  describe: ({ prompt }: { prompt: string }) => prompt,
  waiting: 'Waiting for approval',
} as const;
export const Approval =
  profile.approval || profile.authorize
    ? extension.request('approval', { ...approval, answer: obj({ allow: bool() }) })
    : undefined;
export const Grant = profile.authorize
  ? extension.request('grant', {
      ...approval,
      answer: obj({ choice: oneOf('Allow once', 'Allow similar for this session', 'Deny') }),
    })
  : undefined;
