import assert from 'node:assert/strict';

export async function checkGoal({ harness, ctx, run, fauxAssistantMessage, fauxText }) {
  let extraRequests = 0;
  harness.respond([fauxAssistantMessage([fauxText('prior-run-only')])]);
  await harness.ask('earlier run', ctx);
  let evaluation = '';
  let evaluated = false;
  await run(
    'await tools.pi_goal__tools__goal({args:"Check the machine fixture"}); return {evidence:"current-"+"tool-only"};',
    [
      (input) => {
        evaluation = JSON.stringify(input.messages);
        evaluated = evaluation.includes('Has the condition been satisfied?');
        return fauxAssistantMessage([fauxText('{"ok":true,"reason":"fixture checked"}')]);
      },
      () => {
        extraRequests++;
        return fauxAssistantMessage([fauxText('ok')]);
      },
    ],
  );
  assert.equal(extraRequests, 0, 'Completed goals must not restart the agent');
  assert(evaluated, 'Goal should use the Roam task model');
  assert.match(evaluation, /current-tool-only/);
  assert.doesNotMatch(evaluation, /prior-run-only/);
  let continued = false;
  await run('return await tools.pi_goal__tools__goal({args:"Retry a fixture"})', [
    fauxAssistantMessage([fauxText('{"ok":false,"reason":"more fixture work"}')]),
    (input) => {
      continued = JSON.stringify(input.messages.at(-1)).includes('more fixture work');
      return fauxAssistantMessage([fauxText('finished')]);
    },
    fauxAssistantMessage([fauxText('{"ok":true,"reason":"complete"}')]),
  ]);
  assert(continued, 'An unmet goal must still request a follow-up');
}
