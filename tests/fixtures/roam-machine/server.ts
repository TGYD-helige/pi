import type { FolderPath } from '@earendil-works/pi-roam/v1';
import { contribute, defineFacet } from '@earendil-works/pi-roam/v1';
import {
  thingServer,
  Connection,
  RemoteExecutionEnv,
  piEnvDaemons,
  connectionFetch,
} from '@earendil-works/pi-roam/v1/server';
import { machineStatus, MachineHosts } from '@earendil-works/pi-roam/v1/server/environments';
import { Target, fixture } from './plugin.ts';
export default defineFacet((host) => {
  thingServer(host, Target, {
    implement: ({ thing, self }) => ({ status: machineStatus(self, thing) }),
  });
  contribute(host, fixture.id('host'), (part) =>
    part.contribute(MachineHosts, {
      kind: Target.name,
      async connect() {
        const home = process.env.FIXTURE_HOME;
        const daemon = piEnvDaemons().local;
        if (!home || !daemon) throw Error('Missing pi-env daemon');
        const connection = new Connection({ command: ['/usr/bin/env', 'HOME=' + home, daemon] });
        return {
          host: {
            home: home as FolderPath,
            hidden: [],
            platform: 'posix',
            uploads: home + '/uploads',
            fetch: connectionFetch(connection).fetch,
            env: new RemoteExecutionEnv({ connection, id: 'fixture', cwd: home }),
          },
          close: () => connection.close(),
        };
      },
    }),
  );
});
