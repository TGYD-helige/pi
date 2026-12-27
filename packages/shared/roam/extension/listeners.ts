import type { FeatureContext, FeatureEvents, FeatureOutcome, FeatureReply } from './contracts.ts';

type Handler = (
  event: { type: string },
  context: FeatureContext,
) => FeatureOutcome | Promise<FeatureOutcome>;
export function createListeners() {
  const handlers = new Map<string, Handler[]>();
  return {
    listen<K extends keyof FeatureEvents>(
      name: K,
      handler: (
        event: FeatureEvents[K] & { type: K },
        context: FeatureContext,
      ) => ReturnType<Handler>,
    ) {
      const list = handlers.get(name);
      if (list) list.push(handler as Handler);
      else handlers.set(name, [handler as Handler]);
    },
    names: () => [...handlers.keys()],
    has: (name: string) => handlers.has(name),
    async emit(type: string, data: object, context: FeatureContext) {
      let event: { type: string } & FeatureReply = { ...data, type };
      const result: FeatureReply = {};
      // Pi snapshots listeners per dispatch. A registration made inside a
      // callback is first visible on the next event.
      for (const handler of handlers.get(type)?.slice() ?? []) {
        const value = await handler(event, context);
        if (!value) continue;
        if (value.block || value.action === 'handled') return value;
        if (type === 'input' && value.action === 'transform') {
          result.action = value.action;
          if (value.text !== undefined) result.text = value.text;
          if (value.images) result.images = value.images;
          event = { ...event, ...result };
        } else if (type === 'before_agent_start') {
          if (value.systemPrompt !== undefined) {
            result.systemPrompt = value.systemPrompt;
            event = { ...event, systemPrompt: value.systemPrompt };
          }
          if (value.message) {
            result.message = {
              content: result.message
                ? `${result.message.content}\n\n${value.message.content}`
                : value.message.content,
            };
          }
        } else if (type === 'resources_discover' && value.skillPaths) {
          result.skillPaths ??= [];
          result.skillPaths.push(...value.skillPaths);
        }
      }
      return result;
    },
  };
}
