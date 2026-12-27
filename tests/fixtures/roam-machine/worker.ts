import { writeFileSync, existsSync, watchFile, unwatchFile, unlinkSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { contribute, defineFacet } from '@earendil-works/pi-roam/v1';
import {
  Connection,
  RemoteExecutionEnv,
  openProcess,
  piEnvDaemons,
  connectionFetch,
} from '@earendil-works/pi-roam/v1/worker';
import { MachineEnvs } from '@earendil-works/pi-roam/v1/worker/environments';
import { thingHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { fixture, Target } from './plugin.ts';
export default defineFacet((host, self) => {
  thingHarness(self, Target);
  contribute(host, fixture.id('envs'), (part) => {
    const home = process.env.FIXTURE_HOME;
    const daemon = piEnvDaemons().local;
    if (!home || !daemon) throw Error('Missing fixture home or pi-env daemon');
    const agent = home + '/.pi/agent';
    const connection = part.open(
      async () =>
        new Connection({
          command: [
            '/usr/bin/env',
            'HOME=' + home,
            'PI_CODING_AGENT_DIR=' + agent,
            'PI_AGENT_HOME=' + agent,
            daemon,
          ],
        }),
      (c) => c.close(),
    );
    const marker = home + '/late-process-closed';
    let delayFirst = !existsSync(marker);
    part.contribute(MachineEnvs, [
      {
        kind: Target.name,
        env: async (_m, _w, _location) =>
          new RemoteExecutionEnv({
            connection: connection.value,
            id: 'fixture',
            cwd: home + '/work',
          }),
        process: async (_m, _w, _location, options) => {
          const delay = delayFirst;
          delayFirst = false;
          const child = await openProcess(connection.value, { ...options, cwd: home + '/work' });
          // Model a lost startup acknowledgement. The abandoned process must
          // never receive feature code, and its late handle must be closed.
          if (delay) {
            let written = false;
            const write = child.write.bind(child);
            child.write = (data) => {
              written = true;
              write(data);
            };
            const closed = () => writeFileSync(marker, written ? 'executed' : 'unclaimed');
            void child.exited.then(closed, closed);
            await sleep(4200);
          }
          if (options.argv.at(-1) === 'pi-task-scheduler') {
            const trigger = home + '/stop-scheduler';
            const stop = () => {
              if (!existsSync(trigger)) return;
              unlinkSync(trigger);
              child.close();
            };
            watchFile(trigger, { interval: 50, persistent: false }, stop);
            const cleanup = () => unwatchFile(trigger, stop);
            void child.exited.then(cleanup, cleanup);
          }
          return child;
        },
        fetch: async (_m, _w, input, init) => connectionFetch(connection.value).fetch(input, init),
        uploads: async () => home + '/uploads',
      },
    ]);
  });
});
