import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { footprint } from './benchmark.mjs';

export async function checkLifecycle({
  api,
  ctx,
  harness,
  call,
  locations,
  SessionSettings,
  agent,
  fauxAssistantMessage,
  fauxText,
}) {
  const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const { until, withAbortSignal } = await api('src/api/v1/index');
  const { WorkerBusy } = await api('src/api/v1/worker');
  const expectBusy = async (count) => {
    await (await harness.harness(ctx)).durable.waitForIdle(ctx);
    await harness.host.root(
      async (c) =>
        until(
          await harness.host.registry(WorkerBusy, c),
          (n) => n === count,
          withAbortSignal(AbortSignal.timeout(8000), c),
        ),
      ctx,
    );
  };
  if (locations) {
    // Populate the SDK fixture before restarting its worker. Only the root
    // and last conversation have a persisted task. No follow-up prompt.
    const settings = await harness.host.root(
      async (c) => (await harness.host.registry(SessionSettings, c)).value,
      ctx,
    );
    for (let i = 2; i <= locations; i++)
      settings.conversations.set(String(i), { location: settings.location });
    const { task } = await call('pi_task_scheduler__tools__scheduler_create', {
      type: 'once',
      schedule: '+30m',
      prompt: 'Restore last location',
    });
    const data = join(agent, 'data');
    const hash = (value) => createHash('sha256').update(value).digest('hex');
    const sessionId = 'roam-' + hash(harness.session + ':' + locations);
    const saved = readdirSync(data)
      .filter((f) => f.startsWith('tasks-'))
      .flatMap((f) => json(join(data, f)))
      .find((t) => t.id === task.id);
    assert(saved);
    writeFileSync(
      join(data, 'tasks-' + hash(sessionId) + '.json'),
      JSON.stringify([{ ...saved, sessionId, id: crypto.randomUUID() }]),
    );
    const lock = join(data, 'scheduler-' + hash(sessionId) + '.lock');
    assert.equal(saved.sessionId, 'roam-' + hash(harness.session + ':1'));
    const start = performance.now();
    await harness.restart(ctx);
    const h = await harness.harness(ctx);
    await h.ready(ctx);
    assert.equal(Object.keys(h.locations.value).length, locations);
    const deadline = AbortSignal.timeout(12000);
    while (!existsSync(lock)) {
      assert(!deadline.aborted, 'Last persisted scheduler did not start');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const lastLockMs = performance.now() - start;
    await expectBusy(2);
    const locks = readdirSync(data).filter((f) => f.endsWith('.lock'));
    console.log(
      JSON.stringify({
        locations,
        lastLockMs,
        settledMs: performance.now() - start,
        locks: locks.length,
        ...footprint(),
      }),
    );
    assert.equal(locks.length, 2);
    assert(existsSync(lock));
    assert.deepEqual(harness.errors, []);
  } else {
    const list = () => call('pi_task_scheduler__tools__scheduler_list');
    assert.equal((await list()).total, 0);
    await expectBusy(0);
    const { task } = await call('pi_task_scheduler__tools__scheduler_create', {
      type: 'once',
      schedule: '+30m',
      prompt: 'Keep worker alive',
    });
    await expectBusy(1);
    await harness.restart(ctx);
    await expectBusy(1);
    assert.equal((await list()).total, 1);
    await call('pi_task_scheduler__tools__scheduler_delete', { taskId: task.id });
    await expectBusy(0);
    assert.equal((await list()).total, 0);
    const scheduled = await call('pi_task_scheduler__tools__scheduler_create', {
      type: 'once',
      schedule: '+6s',
      prompt: 'Fire after restart',
    });
    await expectBusy(1);
    await harness.restart(ctx);
    harness.respond([fauxAssistantMessage([fauxText('local-recovery-ok')])]);
    const { durable } = await harness.harness(ctx);
    const root = await durable.root(ctx);
    const deadline = AbortSignal.timeout(15000);
    while (
      !JSON.stringify(await root.entries({}, 100, undefined, ctx)).includes('local-recovery-ok')
    ) {
      assert(!deadline.aborted, 'Scheduled task did not fire after restart');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await expectBusy(0);
    await call('pi_task_scheduler__tools__scheduler_delete', { taskId: scheduled.task.id });
    assert.equal((await list()).total, 0);
    assert.deepEqual(harness.errors, []);
    console.log('Local worker idle, restart, scheduled delivery and cleanup passed');
  }
}
