import {
  agentTool,
  BACKGROUND_CONTEXT,
  defineFacet,
  forbidden,
  type JsonValue,
  type RequestId,
  withAbortSignal,
  withTicks,
} from '@earendil-works/pi-roam/v1';
import {
  normalizeMcpInputSchema,
  RequestSettled,
  raiseAsAgents,
  withRequestInvocation,
} from '@earendil-works/pi-roam/v1/worker';
import {
  againAll,
  againWhen,
  type CodeModeTool,
  managedPart,
  switchesTools,
  thingHarness,
} from '@earendil-works/pi-roam/v1/worker/harness';
import { failureResult } from './failure.ts';
import { approved, createHooks } from './hooks.ts';
import { id } from './identity.ts';
import type { Tool } from './machine.ts';
import { Approval, names, Tools } from './plugin.ts';
import { createPool } from './pool.ts';

export default defineFacet((host, self) => {
  let refresh: (() => void) | undefined;
  let enabled = () => false;
  const pool = createPool(
    host,
    () => enabled(),
    () => refresh?.(),
  );
  const { current, clear } = pool;
  const hooks = createHooks(pool);
  function tool({ name, description, parameters, outputSchema }: Tool): CodeModeTool {
    return {
      name: agentTool(Tools.name, name),
      description,
      parameters: normalizeMcpInputSchema(parameters),
      structuredOutputSchema: outputSchema ?? {},
      replay: 'unsafe',
      async execute(args, api, ctx) {
        if (!enabled() || !api.env) throw forbidden('Extension unavailable here');
        try {
          const session = await current(api.conversationId, ctx);
          const definition = session?.tools.find((t) => t.name === name);
          if (!session || !definition) throw Error('[tool_unavailable] Tool is not enabled here.');
          const checkpoint = api.checkpoint as
            | { request: RequestId; token: string; policyChecks?: string[] }
            | undefined;
          const signal = checkpoint
            ? await api.readSignal(RequestSettled, checkpoint.request, ctx)
            : undefined;
          if (checkpoint && signal?.kind !== 'value')
            return {
              kind: 'sleep' as const,
              signals: [RequestSettled.key(checkpoint.request)],
              checkpoint,
            };
          const decline = (token: string) =>
            session.feature
              .resume(
                api.callId,
                token,
                false,
                withAbortSignal(AbortSignal.timeout(1500), BACKGROUND_CONTEXT),
                name,
                api.models,
              )
              .catch(() => {});
          const allow = signal?.kind === 'value' && approved(signal.value);
          if (allow && checkpoint?.policyChecks) {
            // Run the live ToolTask hooks on every target before releasing the retained batch.
            try {
              for (const [i, args] of checkpoint.policyChecks.entries()) {
                const check = await api.executeTool(agentTool(Tools.name, name), { args }, ctx, {
                  key: 'policy-' + i,
                  progress: false,
                });
                if (check.isError)
                  throw Error(
                    '[tool_call_blocked] Batch authorization failed. No changes were made.',
                  );
              }
            } catch (error) {
              await decline(checkpoint.token);
              throw error;
            }
          }
          const result = checkpoint
            ? await session.feature.resume(
                api.callId,
                checkpoint.token,
                allow,
                ctx,
                name,
                api.models,
              )
            : await session.feature.execute(
                definition,
                api.callId,
                args as Record<string, JsonValue>,
                ctx,
                api.models,
              );
          if (!result) throw Error('[extension_failed] Missing tool result.');
          if ('token' in result) {
            try {
              if (!Approval) throw Error('[approval_unavailable] Unable to request confirmation.');
              const { request } = await raiseAsAgents(
                Approval,
                { input: { prompt: result.prompt }, why: `Confirmation required by ${name}` },
                withRequestInvocation(api, ctx),
              );
              return {
                kind: 'sleep' as const,
                signals: [RequestSettled.key(request)],
                checkpoint: {
                  request,
                  token: result.token,
                  ...(result.policyChecks ? { policyChecks: result.policyChecks } : {}),
                },
              };
            } catch (error) {
              // No checkpoint will resume this prompt. Release its sequential slot now.
              await decline(result.token);
              throw error;
            }
          }
          const value = (result.structuredContent ?? result.details ?? result.content) as JsonValue;
          if (result.isError)
            return {
              output: result.content,
              isError: true as const,
              ...(result.structuredContent !== undefined
                ? { structuredOutput: result.structuredContent as JsonValue }
                : {}),
            };
          return { output: result.content, structuredOutput: value };
        } catch (error) {
          ctx.abortSignal?.throwIfAborted();
          const failure = failureResult(error instanceof Error ? error.message : '');
          return {
            output: failure.content,
            isError: true as const,
            structuredOutput: failure.structuredContent,
          };
        }
      },
    };
  }
  thingHarness(self, Tools, (things) => {
    const nearest = things.at(-1);
    const use = withTicks(nearest?.ref, 'use');
    enabled = () =>
      nearest?.ref.state.value.kind === 'live' &&
      !!withTicks(nearest.ref, 'use') &&
      !!use &&
      !use.disabled.value.includes('enabled');
    if (!enabled()) clear();
    if (!use) return {};
    const entries = pool.tools();
    return {
      ...managedPart(use.disabled.value),
      again: againAll(
        againWhen([use.disabled], (off) => `${off.includes('enabled')}:${off.includes('manage')}`),
        (fn) => {
          refresh = fn;
          return () => {
            if (refresh === fn) refresh = undefined;
          };
        },
      ),
      ...(enabled()
        ? {
            tools: [...entries.values()].map(tool),
            hooks,
            ready: pool.ready,
          }
        : {}),
    };
  });
  switchesTools(self, Tools, {
    description: `${id} extension tools and commands.`,
    names,
    seed: id,
  });
});
