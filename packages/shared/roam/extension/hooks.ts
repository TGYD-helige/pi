import { createHash } from 'node:crypto';
import type { Context, JsonValue, RequestId } from '@earendil-works/pi-roam/v1';
import { inputAuthor } from '@earendil-works/pi-roam/v1/harness';
import {
  CompactionEntry,
  CompactionTask,
  type ConversationId,
  GenerationTask,
  hook,
  LiveDoc,
  type LiveState,
  RequestSettled,
  ResetEntry,
  raiseAsAgents,
  ToolTask,
  withRequestInvocation,
} from '@earendil-works/pi-roam/v1/worker';
import type { HarnessPart } from '@earendil-works/pi-roam/v1/worker/harness';
import { fitsTrace, historyWindow } from './history.ts';
import { id, profile } from './identity.ts';
import { Approval, extension, Grant } from './plugin.ts';
import { commandOperation } from './policies.ts';

import type { Pool } from './pool.ts';

async function runPlugins(pool: Pool, conversationId: ConversationId, ctx: Context) {
  // A boundary can place multiple inputs together. A continuation also retains
  // the failed run's first entry even when its submissions have settled.
  const inputPlugins = await pool.open?.durable.commit(async (tx) => {
    const { run } = await tx.doc(LiveDoc, conversationId);
    if (!run || run.inputs.length > 128) throw Error('Cannot verify run inputs');
    const entries = new Set(run.first ? [run.first] : []);
    for (const id of run.inputs) {
      const input = await tx.submission(id);
      if (!input) throw Error('Missing run input');
      if (input.type === 'input' && input.status === 'placed') entries.add(input.entry);
    }
    const plugins = new Set<string>();
    for (const id of entries) {
      const entry = await tx.entry(id);
      if (!entry) throw Error('Missing run entry');
      const author = inputAuthor(entry);
      if (author?.kind === 'plugin') plugins.add(author.plugin);
    }
    return [...plugins];
  }, ctx);
  if (inputPlugins === undefined) throw Error('Missing run');

  return inputPlugins;
}

async function inputSources(
  pool: Pool,
  conversationId: ConversationId,
  ctx: Context,
  messages: ReturnType<typeof historyWindow>,
) {
  const plugins = await runPlugins(pool, conversationId, ctx);
  const history: [number, string][] = [];
  const times = new Set(messages.filter((m) => m.role === 'user').map((m) => m.timestamp));
  if (times.size) {
    const conversation = await pool.open?.durable.conversation(conversationId, ctx);
    const view = await conversation?.context(ctx);
    if (!view) throw Error('Missing conversation');
    for (const [index, entry] of view.entries.entries()) {
      const author = inputAuthor(entry);
      if (author?.kind !== 'plugin') continue;
      for (const message of view.contributions[index] ?? []) {
        if (message.role === 'user' && times.has(message.timestamp))
          history.push([message.timestamp, author.plugin]);
      }
    }
  }
  return { plugins, history };
}

export function approved(value: { status: string; result?: JsonValue | undefined }) {
  const answer = value.result;
  return (
    value.status === 'resolved' &&
    answer !== null &&
    typeof answer === 'object' &&
    'allow' in answer &&
    answer.allow === true
  );
}
const completion = ['agent_end', 'agent_before_settle', 'agent_settled'];
export function createHooks(pool: Pool): NonNullable<HarnessPart['hooks']> {
  const { current } = pool;
  return [
    ...(profile.compaction
      ? [
          hook(CompactionTask, {
            async beforeCompact({ reason }, api, ctx) {
              const session = await current(api.conversationId, ctx);
              if (session) {
                session.compacting = true;
                await session.feature.emit('session_before_compact', { reason }, ctx);
              }
              return undefined;
            },
          }),
        ]
      : []),
    hook(GenerationTask, {
      async beforeRequest({ messages }, api, ctx) {
        const known = await current(api.conversationId, ctx);
        if (!known || (known.feature.closed && !known.skillsOnly)) return;
        known.running = true;
        known.yielded = false;
        known.feature.useModels(api.models);
        if (profile.selectModel) {
          const { model } = await api.agent(ctx);
          const selected = JSON.stringify(model ?? null);
          if (known.selected !== selected) {
            await known.feature.selectModel(
              model ? api.models.getModel(model.provider, model.modelId) : undefined,
              ctx,
            );
            known.selected = selected;
          }
        }
        if (profile.compaction) {
          const change = await pool.open?.durable.commit(
            (tx) => tx.latestHeadMarker(api.conversationId),
            ctx,
          );
          if (
            change &&
            (change.kind === CompactionEntry.kind || change.kind === ResetEntry.kind) &&
            (!known.lastChange || change.id > known.lastChange)
          ) {
            const compact = change.kind === CompactionEntry.kind;
            // An empty summary still records a completed compaction without sending its text.
            const summary =
              profile.observe && !known.feature.capturePayloads ? '' : change.model?.[0]?.content;
            await known.feature.emit(
              compact ? 'session_compact' : 'session_tree',
              compact
                ? {
                    headMarker: change.id,
                    compactionEntry: {
                      summary:
                        typeof summary === 'string'
                          ? summary
                          : JSON.stringify(summary)?.slice(0, 51200),
                    },
                  }
                : {},
              ctx,
            );
            known.compacting = false;
            known.lastChange = change.id;
            delete known.inputTime;
          } else if (known.compacting) {
            known.compacting = false;
            await known.feature.emit('session_compact_failed', {}, ctx);
          }
        }
        const trackHistory = known.feature.has('history');
        const trackSources = trackHistory || known.feature.has('input_plugins');
        const needsInput =
          trackSources ||
          known.feature.has('input') ||
          known.feature.has('before_agent_start') ||
          completion.some(known.feature.has);
        if (!needsInput && !known.skills && !known.guidelines?.length) return;
        const last = messages.findLast((m) => m.role === 'user');
        if (last?.role !== 'user') return;
        const session = known;
        // The next provider request already contains committed tool results.
        // Keep evaluation separate from the older history used to derive goals.
        if (profile.continuation && session.feature.retained)
          session.run = historyWindow(messages.slice(messages.lastIndexOf(last)), 'text');
        if (needsInput && session.inputTime !== last.timestamp) {
          const text =
            typeof last.content === 'string'
              ? last.content
              : last.content
                  .filter((c) => c.type === 'text')
                  .map((c) => c.text)
                  .join('\n');
          const images =
            typeof last.content === 'string' || (!profile.images && !profile.observe)
              ? undefined
              : last.content.filter((c) => c.type === 'image');
          const history = profile.history ? historyWindow(messages.slice(), profile.history) : [];
          const sources = trackSources
            ? await inputSources(pool, api.conversationId, ctx, trackHistory ? history : [])
            : undefined;
          const reply = await session.feature.input(text, images, history, ctx, sources);
          session.inputTime = last.timestamp;
          session.instructions = reply.prompt?.slice(0, 64000);
          // Recalled data has user-level authority, even when supplied by an extension.
          const extra = reply.extra?.slice(0, 64000);
          const transformed = reply.input?.action === 'transform';
          const content =
            typeof last.content === 'string' ? [{ type: 'text' as const, text }] : last.content;
          session.transformed =
            transformed || extra
              ? {
                  ...last,
                  content: [
                    ...(transformed
                      ? [
                          { type: 'text' as const, text: reply.input?.text ?? text },
                          ...(reply.input?.images ?? content.filter((c) => c.type === 'image')),
                        ]
                      : content),
                    ...(extra ? [{ type: 'text' as const, text: extra }] : []),
                  ],
                }
              : undefined;
        }
        const result = messages.map((m) =>
          m === last && session.transformed ? session.transformed : m,
        );
        const guidelines = session.guidelines?.filter(
          (line) => !session.instructions?.includes(line),
        );
        const instructions = [
          session.instructions,
          session.skills,
          guidelines?.length
            ? `Use tools in the ${id.replaceAll('-', '_')}__tools__ namespace.\n${guidelines.join('\n')}`
            : undefined,
        ]
          .filter(Boolean)
          .join('\n\n');
        if (instructions)
          result.splice(result[0]?.role === 'system' ? 1 : 0, 0, {
            role: 'system',
            content: instructions.slice(0, 64000),
            timestamp: last.timestamp,
          });
        return { messages: result };
      },
      async beforeProviderRequest({ model, payload }, api, ctx) {
        if (profile.observe) {
          const session = await current(api.conversationId, ctx);
          await session?.feature.provider(model, payload, ctx);
          if (session && pool.open && !session.detach && session.feature.has('message_update')) {
            let seen = false;
            let attempt = 0;
            const watch = await pool.open.durable.observeConversation(
              api.conversationId,
              {
                end() {},
                advance(call) {
                  if (call.kind !== 'value') return;
                  const generation = (
                    call.value.docs[LiveDoc.definition.kind] as LiveState | undefined
                  )?.generation;
                  if (!generation) {
                    seen = false;
                    attempt = 0;
                    return;
                  }
                  if (attempt !== generation.attempt) {
                    seen = false;
                    attempt = generation.attempt;
                  }
                  if (seen || !generation.message?.content?.length) return;
                  const hasContent = generation.message.content.some(
                    (block) =>
                      block.type === 'toolCall' ||
                      (block.type === 'text' && block.text) ||
                      (block.type === 'thinking' && block.thinking),
                  );
                  if (!hasContent) return;
                  seen = true;
                  // A committed partial has a timestamp, but is not a raw provider frame.
                  void session.feature
                    .emit(
                      'message_update',
                      {
                        assistantMessageEvent: { type: 'roam_partial', attempt },
                      },
                      pool.lifetime,
                    )
                    .catch(() => {});
                },
              },
              ctx,
              { min: 1, max: 2 },
            );
            if (session.feature.closed) watch.detach();
            else session.detach = watch.detach;
          }
        }
        return undefined;
      },
      async onRunEnd(end, api, ctx) {
        const session = pool.lookup(api.conversationId);
        // Recovery starts a fresh process without replaying the interrupted run.
        if (!session?.running) return;
        session.running = false;
        delete session.run;
        if (session.yielded || !completion.some(session.feature.has)) return;
        const outcome =
          end.kind === 'answered' && !end.cut
            ? 'completed'
            : end.reason === 'aborted'
              ? 'aborted'
              : 'error';
        await session.feature.end(ctx, outcome);
      },
      async afterResponse(message, api, ctx) {
        const known = pool.lookup(api.conversationId);
        if (!known?.running || !['turn_end', 'message_end', ...completion].some(known.feature.has))
          return;
        const session = await current(api.conversationId, ctx);
        if (session === known) await session.feature.response(message, ctx);
      },
      async afterTools(_assistant, _results, api, ctx) {
        const known = pool.lookup(api.conversationId);
        if (known?.running && known.feature.has('turn_end')) {
          const session = await current(api.conversationId, ctx);
          if (session === known) await session.feature.afterTools(ctx);
        }
        return undefined;
      },
      async onYield(answer, api, ctx) {
        if (!profile.continuation) return;
        const known = pool.lookup(api.conversationId);
        if (!known?.running) return;
        const session = await current(api.conversationId, ctx);
        if (session !== known) return;
        const run = session.run ?? [];
        delete session.run;
        session.yielded = true;
        const next = await session.feature.end(
          ctx,
          'completed',
          historyWindow([...run, answer], 'text'),
        );
        if (next) return { kind: 'continue' as const, continue: next };
      },
    }),
    ...(profile.observe
      ? [
          hook(ToolTask, {
            async beforeTool(call, api, ctx) {
              const session = await current(api.conversationId, ctx).catch(() => undefined);
              await session?.feature.emit(
                'tool_execution_start',
                {
                  toolCallId: call.id,
                  toolName: call.name,
                  ...(session.feature.capturePayloads
                    ? { args: fitsTrace(call.arguments) ? call.arguments : { truncated: true } }
                    : {}),
                },
                ctx,
              );
              return undefined;
            },
            async afterTool(call, result, api, ctx) {
              const session = await current(api.conversationId, ctx);
              if (!session) return;
              const include = session.feature.capturePayloads;
              const content = !include
                ? undefined
                : fitsTrace(result.output)
                  ? result.output
                  : [{ type: 'text', text: '[truncated] Tool output exceeded the trace limit.' }];
              await session.feature.emit(
                'tool_execution_end',
                {
                  toolCallId: call.id,
                  toolName: call.name,
                  isError: !!result.isError,
                  ...(content ? { result: { content } } : {}),
                },
                ctx,
              );
              return undefined;
            },
          }),
        ]
      : []),
    ...(profile.authorize
      ? [
          hook(ToolTask, {
            async beforeTool(call, api, ctx) {
              try {
                const session = await current(api.conversationId, ctx);
                if (!session)
                  return {
                    block: '[tool_call_blocked] No authorized working folder for policy checks.',
                  };
                const inputPlugins = await runPlugins(pool, api.conversationId, ctx);
                const name =
                  call.name.startsWith('pi_') && call.name.includes('__tools__')
                    ? call.name.split('__tools__').at(-1)
                    : call.name;
                const checks = [{ toolName: name, input: call.arguments }];
                const operation = commandOperation(call.name, call.arguments.args);
                if (operation) checks.push(operation);
                const memo = extension.id('approval');
                type Asked = { request: RequestId; signature: string };
                const asked = await api.memo<Asked>(memo, ctx);
                const signature = (prompt: string) =>
                  createHash('sha256')
                    .update(JSON.stringify([session.location, call.name, call.arguments, prompt]))
                    .digest('hex');
                const settled = asked
                  ? await api.readSignal(RequestSettled, asked.request, ctx)
                  : undefined;
                const value = settled?.kind === 'value' ? settled.value : undefined;
                const choice =
                  value?.status === 'resolved' &&
                  value.result &&
                  typeof value.result === 'object' &&
                  'choice' in value.result
                    ? value.result.choice
                    : undefined;
                const grant = choice === 'Allow similar for this session';
                if (value && !approved(value) && choice !== 'Allow once' && !grant)
                  return { block: '[tool_call_blocked] Approval was declined or expired.' };
                const prompts = new Map<
                  string,
                  { prompt: string; digest: string; session: boolean }
                >();
                for (const check of checks) {
                  const data = { toolCallId: call.id, inputPlugins, ...check };
                  const reply = await session.feature.authorize(data, null, ctx);
                  if (reply.challenge) prompts.set(check.toolName ?? call.name, reply.challenge);
                  else if (reply.block)
                    return { block: reply.reason ?? '[tool_call_blocked] Execution refused.' };
                }
                if (prompts.size) {
                  const challenges = [...prompts.values()];
                  const prompt = [call.name, ...challenges.map((c) => c.prompt)].join('\n');
                  const digest = signature(JSON.stringify(challenges));
                  const type = challenges.every((c) => c.session) ? Grant : Approval;
                  if (!type || prompt.length > 20000 || (asked && asked.signature !== digest))
                    return { block: '[tool_call_blocked] Approval cannot be verified.' };
                  if (!value) {
                    const receipt =
                      asked ??
                      (await raiseAsAgents(
                        type,
                        {
                          input: { prompt },
                          why: 'The policy requires approval before execution.',
                        },
                        withRequestInvocation(
                          {
                            conversationId: api.conversationId,
                            callId: call.id,
                            taskId: api.taskId,
                          },
                          ctx,
                        ),
                      ));
                    if (!asked)
                      await api.memo<Asked>(
                        memo,
                        { request: receipt.request, signature: digest },
                        ctx,
                      );
                    return { sleep: { signals: [RequestSettled.key(receipt.request)] } };
                  }
                  for (const check of checks) {
                    const challenge = prompts.get(check.toolName ?? call.name);
                    const reply = await session.feature.authorize(
                      { toolCallId: call.id, inputPlugins, ...check },
                      challenge ? { digest: challenge.digest, session: grant } : null,
                      ctx,
                    );
                    if (reply.block || reply.challenge)
                      return {
                        block:
                          reply.reason ?? '[tool_call_blocked] Policy changed during approval.',
                      };
                  }
                }
                return undefined;
              } catch {
                return { block: '[tool_call_blocked] The policy could not be verified.' };
              }
            },
          }),
        ]
      : []),
  ];
}
