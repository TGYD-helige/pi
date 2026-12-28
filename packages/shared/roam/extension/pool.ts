import { createHash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import {
  awaitWithContext,
  BACKGROUND_CONTEXT,
  type Context,
  contribute,
  type FacetHost,
  forbidden,
  type JsonValue,
  type PiRoamPrincipal,
  sleep,
  untilAborted,
  withAbortSignal,
} from '@earendil-works/pi-roam/v1';
import { conversationId, conversationKey, type Location } from '@earendil-works/pi-roam/v1/harness';
import {
  type ConversationId,
  defineDocFamily,
  defineExtension,
  defineTask,
  type Message,
  WorkerBusy,
  WorkerRuntime,
} from '@earendil-works/pi-roam/v1/worker';
import {
  MachineProcesses,
  type MachineProcessStarter,
} from '@earendil-works/pi-roam/v1/worker/environments';
import {
  HarnessPlugins,
  HeldThings,
  type OpenHarness,
  SessionHarness,
} from '@earendil-works/pi-roam/v1/worker/harness';
import { agentToolErrorResult } from './agent-error.ts';
import { capacity, idleKey } from './capacity.ts';
import { catalog } from './catalog.ts';
import { discover } from './discovery.ts';
import { id, profile } from './identity.ts';
import { createSession, type Tool } from './machine.ts';
import { extension } from './plugin.ts';

// Optional producers and telemetry share a session worker. Chord contributions
// to an absent plugin would generate registry_undeclared on every standalone load.
const usage = channel('@amaster.ai/pi-shared:model-usage');
type Usage = { runtime: string; producer: string; key: string; location: Location; event: object };
type Session = {
  key: string;
  yielded?: boolean;
  released?: boolean;
  running: boolean;
  probe: boolean;
  retry?: ReturnType<typeof setTimeout>;
  failures: number;
  started: number;
  detach?: () => void;
  location: Location;
  feature: ReturnType<typeof createSession>;
  ready: Promise<void>;
  tools: Tool[];
  skills?: string;
  skillsOnly?: boolean;

  run?: Message[];
  inputTime?: number;
  compacting?: boolean;
  lastChange?: number;
  selected?: string;
  transformed?: Message;
  instructions?: string;
  guidelines?: string[];
};

export function createPool(
  host: FacetHost<PiRoamPrincipal>,
  enabled: () => boolean,
  refresh: () => void,
) {
  const documents = profile.documents
    ? defineDocFamily<{ value: JsonValue }, null>({
        kind: extension.id('work-state'),
        family: true,
        version: 1,
        scope: 'conversation',
        history: 'latest',
        fork: 'initial',
        initial: () => ({ value: null }),
        checkpointWhen: () => true,
      })
    : undefined;
  const sessions = new Map<string, Session>();
  // Roam exposes provider access on tasks and hooks, not on OpenHarness.
  // A cold channel can request the catalog without submitting an owner turn.
  const boot =
    profile.background && profile.models === true
      ? defineTask<number, { phase: 'load' }, null>({
          name: extension.id('load-models'),
          version: 1,
          initial: () => ({ phase: 'load' }),
          phases: {
            async load(task, runtime, ctx) {
              const key = conversationKey(task.conversationId);
              const ref = (await runtime.agent(ctx)).model;
              const session = sessions.get(key);
              if (session?.started === task.input && enabled() && !session.feature.closed) {
                const models = runtime.models;
                session.feature.useModels(models);
                await session.feature.selectModel(
                  ref ? models.getModel(ref.provider, ref.modelId) : undefined,
                  ctx,
                );
              }
              await runtime.commit(
                () => ({ status: 'terminal', outcome: { status: 'completed', result: null } }),
                ctx,
              );
            },
          },
          abort: (_task, runtime, ctx) =>
            runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
        })
      : undefined;
  let busy: ((value: number) => void) | undefined;
  let discovery: ReturnType<typeof discover> | undefined;
  const denied = new Set<string>();
  let scanning = false;
  function activity() {
    busy?.(
      Number(scanning) +
        [...sessions.values()].filter((s) => s.retry || (!s.feature.closed && s.feature.retained))
          .length,
    );
  }
  let runtimeId: string;
  let lifetime: Context;
  let open: OpenHarness | undefined;
  let places: Readonly<Record<string, Location>> = {};
  let starter: MachineProcessStarter | undefined;
  const closing = new Map<string, Promise<void>>();
  function release(session: Session, replacing = false) {
    if (!replacing) clearTimeout(session.retry);
    if (session.released) return closing.get(session.key) ?? Promise.resolve();
    session.released = true;
    session.detach?.();
    if (session.skillsOnly && session.feature.closed) return Promise.resolve();
    const done = session.feature
      .close()
      .catch(() => console.error(`[${id}] shutdown failed`))
      .finally(() => closing.delete(session.key));
    closing.set(session.key, done);
    return done;
  }

  function clear() {
    for (const session of sessions.values()) release(session);
    sessions.clear();
    discovery?.abort();
    discovery = undefined;
    denied.clear();
    scanning = false;
    activity();
  }
  // A lost process may have committed its last operation. Restart only the
  // service, never the interrupted request, and recheck Work access each time.
  function recover(key: string, session: Session) {
    if (sessions.get(key) !== session || !enabled()) return;
    activity();
    if (!profile.background) {
      sessions.delete(key);
      release(session);
      refresh();
      return;
    }

    clearTimeout(session.retry);
    const delay = Math.min(30000, 500 * 2 ** Math.min(6, session.failures));
    session.retry = setTimeout(async () => {
      if (sessions.get(key) !== session || !enabled() || !open) return;
      try {
        const location = await open.location(
          key as Parameters<OpenHarness['location']>[0],
          lifetime,
        );
        if (sessions.get(key) !== session || !enabled()) return;
        await get(key, location, lifetime, session.failures + 1);
      } catch {
        if (sessions.get(key) === session) {
          session.failures++;
          recover(key, session);
        }
      }
    }, delay);
    activity();
  }
  async function get(
    key: string,
    location: Location | undefined,
    ctx: Context,
    failures = 0,
    mode?: 'seed' | 'probe',
  ) {
    const source = open;
    const env = location && (await source?.env(location, ctx));
    if (open !== source) return;
    const active = places[key];
    if (
      active &&
      location &&
      (active.machine !== location.machine || active.folder !== location.folder)
    )
      return;
    ctx.abortSignal?.throwIfAborted();
    if (mode && !active) return;
    if (profile.background && active && enabled() && location && !env) denied.add(key);
    else denied.delete(key);
    const previous = sessions.get(key);
    if (!enabled() || !env || !location || !starter) {
      if (previous) release(previous);
      sessions.delete(key);
      activity();
      return;
    }
    if (
      previous &&
      ((!previous.released && !previous.feature.closed) || previous.skillsOnly) &&
      previous.location.machine === location.machine &&
      previous.location.folder === location.folder
    ) {
      if (!mode && previous.probe) {
        previous.probe = false;
        refresh();
      }
      // Map insertion order is the LRU order. Do not evict a live run.
      sessions.delete(key);
      sessions.set(key, previous);
      await awaitWithContext(previous.ready, ctx);
      return sessions.get(key) === previous ? previous : undefined;
    }
    // A shutdown listener can still write to this conversation's snapshot.
    // Keep the retry owner in the pool across shutdown and the next access check.
    const retiring = previous && !previous.released ? release(previous, true) : closing.get(key);
    if (retiring) {
      await awaitWithContext(retiring, ctx);
      if (source !== open || !enabled()) return;
      return get(key, location, ctx, failures, mode);
    }
    if (!previous && sessions.size >= capacity) {
      // Timers and approvals can settle between calls. Recheck stale pins
      // only on pressure, never on the ordinary prompt path.
      if (idleKey(sessions) === undefined) {
        const check = withAbortSignal(AbortSignal.timeout(1500), ctx);
        await Promise.all(
          [...sessions.values()]
            .filter((s) => !s.running && !s.feature.busy && s.feature.retained && !s.feature.closed)
            .map((s) => s.feature.checkRetention(check).catch(() => {})),
        );
        ctx.abortSignal?.throwIfAborted();
        if (open !== source || !enabled()) return;
        if (sessions.has(key) || sessions.size < capacity || idleKey(sessions) !== undefined)
          return get(key, location, ctx, failures, mode);
      }
      const victim = idleKey(sessions);
      if (victim === undefined || closing.size >= capacity)
        throw Error('[extension_busy] Too many active conversations.');
      release(sessions.get(victim)!);
      sessions.delete(victim);
      refresh();
    }
    let loading: Promise<void> | undefined;
    async function loadModels() {
      if (!source || !boot) throw forbidden('Model access unavailable');
      const ctx = withAbortSignal(AbortSignal.timeout(15000), lifetime);
      await source.ready(ctx);
      if (
        !location ||
        !(await source.env(location, ctx)) ||
        source !== open ||
        sessions.get(key) !== session ||
        !enabled()
      )
        throw forbidden('Model access unavailable');
      const task = await source.durable.commit(
        (tx) =>
          tx.createTask(boot, session.started, {
            conversationId: conversationId(key as Parameters<typeof conversationId>[0]),
            ownership: { kind: 'conversation' },
            background: true,
            abandonOnRestart: true,
          }),
        ctx,
      );
      await source.durable.waitForTask(task, ctx);
    }
    async function currentContext(signal: AbortSignal, deadline = AbortSignal.timeout(14000)) {
      const ctx = withAbortSignal(AbortSignal.any([signal, deadline]), lifetime);
      if (
        !source ||
        !location ||
        !(await source.env(location, ctx)) ||
        source !== open ||
        !enabled() ||
        session.feature.closed ||
        sessions.get(key) !== session ||
        ctx.abortSignal?.aborted
      )
        throw forbidden('Work session unavailable');
      return ctx;
    }
    const session: Session = {
      key,
      running: false,
      probe: mode === 'probe',
      failures,
      started: Date.now(),
      location,
      ready: Promise.resolve(),
      feature: createSession(
        starter,
        env,
        `${runtimeId}:${key}`,
        async (text, signal) => {
          const requestId = randomUUID();
          if (profile.background !== 'submit' || !source) throw forbidden('Submission unavailable');
          const ctx = await currentContext(signal);
          await source.submit(
            key as Parameters<OpenHarness['submit']>[0],
            {
              text,
              requestId,
              author: { kind: 'plugin', plugin: extension.name, name: id },
              whenBusy: 'followUp',
            },
            ctx,
          );
        },
        (event) => {
          try {
            if (profile.models && usage.hasSubscribers)
              usage.publish({
                runtime: runtimeId,
                producer: id,
                key,
                location,
                event,
              } satisfies Usage);
          } catch {
            /* Telemetry is optional. */
          }
        },
        (tools) => {
          if (sessions.get(key) !== session || !enabled()) return;
          session.tools = tools;
          session.guidelines = [...new Set(tools.flatMap((t) => t.promptGuidelines ?? []))];
          if (session.probe) return;
          refresh();
        },
        () => {
          if (Date.now() - session.started > 60000) session.failures = 0;
          recover(key, session);
        },
        activity,
        boot
          ? (signal) => {
              loading ??= loadModels().finally(() => {
                loading = undefined;
              });
              return awaitWithContext(loading, withAbortSignal(signal, lifetime));
            }
          : undefined,
        documents && source
          ? async ({ key: name, value }, signal) => {
              const deadline = AbortSignal.timeout(14000);
              const ctx = await currentContext(signal, deadline);
              const owner = conversationId(key as Parameters<typeof conversationId>[0]);
              const member = createHash('sha256')
                .update(JSON.stringify([location.machine, location.folder, name]))
                .digest('hex');
              if (value === undefined)
                return (await source.durable.snapshot(documents, owner, member, ctx))?.value;
              // A write already submitted to Durable must survive Work shutdown.
              const write = value === null ? ctx : withAbortSignal(deadline, BACKGROUND_CONTEXT);
              await source.durable.commit(async (tx) => {
                if (value === null) await tx.retireDoc(documents, owner, member);
                else (await tx.doc(documents, owner, member, null)).value = value;
              }, write);
            }
          : undefined,
      ),
      tools: [],
    };
    clearTimeout(previous?.retry);
    sessions.set(key, session);
    session.ready = session.feature
      .start(lifetime)
      .then(async ({ skills, disposable }) => {
        if (sessions.get(key) !== session || !enabled()) return;
        session.skills = skills;
        // Keep a snapshot only when its files outlive the machine process.
        if (!session.tools.length && disposable) {
          session.skillsOnly = true;
          await release(session);
        }
        // A successful retry can be idle from its first frame.
        activity();
      })
      .catch((error) => {
        release(session);
        if (sessions.get(key) === session) {
          if (profile.background && !session.probe) recover(key, session);
          else sessions.delete(key);
        }
        activity();
        lifetime.abortSignal?.throwIfAborted();
        throw Error(
          agentToolErrorResult({
            code: 'extension_start_failed',
            message: 'Work extension initialization failed.',
            cause: {
              source: 'roam',
              message: error instanceof Error ? error.message : String(error),
            },
          }).content[0]!.text,
        );
      });
    await awaitWithContext(session.ready, ctx);
    if (sessions.get(key) !== session || !enabled()) return;
    return session;
  }
  async function current(conversationId: ConversationId, ctx: Context) {
    const key = conversationKey(conversationId);
    const source = open;
    const location = await source?.location(key, ctx);
    if (source === open) return get(key, location, ctx);
  }
  contribute(host, extension.id('runtime'), (part) => {
    if (boot)
      part.contribute(HarnessPlugins, [
        defineExtension({ name: extension.id('tasks'), tasks: [boot] }),
      ]);
    if (profile.background) {
      const running = part.writable(0);
      part.contribute(WorkerBusy, running);
      busy = (value) => running.set(value);
    }
    function observe(message: unknown) {
      const { runtime, producer, key, location, event } = message as Usage;
      if (runtime !== runtimeId || !profile.producers?.includes(producer)) return;
      const session = sessions.get(key);
      if (
        !session ||
        session.location.machine !== location.machine ||
        session.location.folder !== location.folder
      )
        return;
      void session.feature.emit('auxiliary', event, lifetime).catch(() => {});
    }
    const runtime = part.registry(WorkerRuntime);
    const harness = part.registry(SessionHarness);

    const processes = part.registry(MachineProcesses);
    const held = part.registry(HeldThings);
    part.onLive(async (ctx) => {
      runtimeId = runtime.value.session;
      lifetime = ctx;
      starter = processes.value;
      const opened = await harness.watch(ctx);
      const holding = await held.watch(ctx);
      let stop: (() => Promise<unknown>) | undefined;
      async function follow() {
        await stop?.();
        clear();
        places = {};
        open = harness.value;
        if (!open) return;
        const locations = await open.locations.watch(ctx);
        places = locations.value;
        stop = () => locations.stop();
        locations.start(async (event) => {
          if (event.kind !== 'value') return;
          const previous = places;
          places = event.value;
          for (const [key, session] of sessions) {
            const location = places[key];
            if (
              !location ||
              location.machine !== session.location.machine ||
              location.folder !== session.location.folder
            ) {
              release(session);
              sessions.delete(key);
              activity();
              refresh();
            }
          }
          if (discovery) {
            for (const key of denied) if (!places[key]) denied.delete(key);
            discovery.enqueue(
              Object.keys(places).filter(
                (key) =>
                  previous[key]?.machine !== places[key]?.machine ||
                  previous[key]?.folder !== places[key]?.folder,
              ),
            );
          }
        });
      }
      try {
        if (profile.observe) usage.subscribe(observe);
        opened.start(follow);
        holding.start(async () => {
          const retry = [...denied];
          for (const [key, session] of [...sessions]) {
            if (!(await open?.env(session.location, ctx)) && sessions.get(key) === session) {
              if (discovery) denied.add(key);
              release(session);
              sessions.delete(key);
              activity();
              refresh();
            }
          }
          discovery?.enqueue(retry);
        });
        await follow();
        await untilAborted(ctx);
      } finally {
        if (profile.observe) usage.unsubscribe(observe);
        starter = undefined;
        open = undefined;
        clear();
        await Promise.all(closing.values());
        await opened.stop();
        await holding.stop();
        await stop?.();
      }
    });
  });

  async function restore(key: string, ctx: Context, probe: boolean) {
    // A pending probe must never evict a running task or an approval.
    while (
      places[key] &&
      !sessions.has(key) &&
      sessions.size >= capacity &&
      idleKey(sessions) === undefined
    )
      await sleep(1000, ctx);
    if (!enabled() || sessions.has(key) || !places[key]) return true;
    try {
      const session = await get(
        key,
        places[key],
        ctx,
        0,
        probe && sessions.size ? 'probe' : 'seed',
      );
      if (session?.probe && sessions.get(key) === session) {
        // A foreground request claims its probe before awaiting startup.
        if (session.feature.retained || session.feature.busy) {
          session.probe = false;
          refresh();
        } else {
          sessions.delete(key);
          await release(session);
        }
      }
      return true;
    } catch {
      ctx.abortSignal?.throwIfAborted();
      console.error(`[${id}] Work startup failed`);
      return false;
    }
  }

  return {
    clear,
    current,
    lookup: (id: ConversationId) => sessions.get(conversationKey(id)),
    tools: () => catalog([...sessions.values()].filter((s) => !s.probe)),
    get open() {
      return open;
    },
    get lifetime() {
      return lifetime;
    },
    async ready(ctx: Context) {
      if (!open || discovery) return;
      const [first, ...rest] = Object.keys(places);
      if (!profile.background) {
        if (first && !sessions.size) await restore(first, ctx, false);
        return;
      }
      // A catalog update replaces the harness part and cancels its ready
      // context. Recovery belongs to the open session, not the first catalog.
      discovery = discover(lifetime, first, rest, restore, (active) => {
        scanning = active;
        activity();
      });
      if (discovery.seed) await awaitWithContext(discovery.seed, ctx);
    },
  };
}
export type Pool = ReturnType<typeof createPool>;
