import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
export async function checkScheduler({
  harness,
  ctx,
  call,
  run,
  remote,
  agent,
  target,
  model,
  provider,
  fauxAssistantMessage,
  fauxText,
}) {
  assert.equal((await call('pi_task_scheduler__tools__scheduler_list')).total, 0);
  const task = await run(
    'const {task}=await tools.pi_task_scheduler__tools__scheduler_create({type:"once",schedule:"+30m",prompt:"Scheduler fixture"}); return await tools.pi_task_scheduler__tools__scheduler_run_now({taskId:task.id})',
    [fauxAssistantMessage([fauxText('scheduler-received')])],
  );
  assert.ok(task.task.id);
  const { durable } = await harness.harness(ctx);
  // run_now acknowledges dispatch before the scheduler submits its follow-up.
  const root = await durable.root(ctx);
  const deadline = Date.now() + 10000;
  while (
    !JSON.stringify(await root.entries({}, 100, undefined, ctx)).includes('scheduler-received')
  ) {
    assert(Date.now() < deadline, 'Scheduled prompt was not answered');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await durable.waitForIdle(ctx);
  const cron = async (args) => (await call('pi_task_scheduler__tools__cron', { args }))[0].text;
  if (remote) {
    // This pi-env daemon runs as a local fixture in a private home. Its
    // scheduler's own lock gives us a positive recovery signal without
    // issuing a prompt (which would incidentally start the service).
    const scheduled = await call('pi_task_scheduler__tools__scheduler_create', {
      type: 'once',
      schedule: '+8s',
      prompt: 'Recover scheduled work',
    });
    const data = join(agent, 'data');
    const tasks = readdirSync(data)
      .filter((name) => name.startsWith('tasks-'))
      .flatMap((name) => json(join(data, name)));
    const pending = tasks.find((t) => t.id === scheduled.task.id);
    assert.deepEqual(pending.model, { provider, model });
    harness.respond([fauxAssistantMessage([fauxText('recovered-scheduled-work')])]);
    const lock = readdirSync(data).find((name) => /^scheduler-.*\.lock$/.test(name));
    assert(lock, 'Scheduler must acquire the Work lock');
    const owner = () =>
      existsSync(join(data, lock)) ? Number(readFileSync(join(data, lock), 'utf8')) : 0;
    const original = owner();
    assert(Number.isSafeInteger(original) && original > 1);
    writeFileSync(join(target, 'stop-scheduler'), '');
    const deadline = Date.now() + 15000;
    while (!owner() || owner() === original) {
      assert(Date.now() < deadline, 'Scheduler did not recover without user interaction');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    while (
      !JSON.stringify(await root.entries({}, 100, undefined, ctx)).includes(
        'recovered-scheduled-work',
      )
    ) {
      assert(Date.now() < deadline, 'Pending task failed to fire after process replacement');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await durable.waitForIdle(ctx);
    assert.match(await cron('delete ' + scheduled.task.id), /Deleted/);
    assert.equal((await call('pi_task_scheduler__tools__scheduler_list')).total, 1);
  }
  assert.match(await cron('disable ' + task.task.id), /Disabled/);
  assert.match(await cron('enable ' + task.task.id), /Enabled/);
  assert.match(await cron('delete ' + task.task.id), /Deleted/);
  assert.equal((await call('pi_task_scheduler__tools__scheduler_list')).total, 0);
}
