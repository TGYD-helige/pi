import { AsyncLocalStorage } from 'node:async_hooks';
import { open } from 'node:fs/promises';
import type { RoamProfile, WorkHost } from '@amaster.ai/pi-shared';
import { completeModelRequest } from '@amaster.ai/pi-shared/models';
import { ChannelBridge, type ChannelPrompt, formatBridgePrompt } from './bridge.js';
import { registerFeature as register } from './feature.js';
import type { ChannelRegistry } from './registry.js';
import type { BridgeConfig } from './types.js';

export const profile = {
  models: true,
  selectModel: true,
  background: true,
  documents: true,
} satisfies RoamProfile;

const failures = {
  model: 'Channel model request failed. Check the Roam model configuration.',
  attachment: 'Cannot read the channel attachment. Check the image and its size, then resend it.',
  history: 'Cannot access channel history. Check the Roam session and retry.',
};

type Message = Parameters<typeof completeModelRequest>[2]['messages'][number];

// Each channel conversation has its own history. Never inject inbound channel messages into
// the owner's interactive conversation or grant them its workspace tools.
export function registerFeature(host: WorkHost) {
  // Listeners installed by /channel reload outlive that tool call's model access.
  const inSession = AsyncLocalStorage.snapshot();
  register(
    host,
    class extends ChannelBridge {
      constructor(config: BridgeConfig | undefined, cwd: string, registry: ChannelRegistry) {
        const histories = new Map<string, Message[]>();
        const persistent = config?.persistSessions !== false;
        const document =
          host.document ??
          (() => {
            throw Error(failures.history);
          });
        const invoke: ChannelPrompt = async (options) => {
          let stage: keyof typeof failures = 'model';
          let deadline: AbortSignal | undefined;
          try {
            deadline = AbortSignal.timeout(options.timeoutMs);
            const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
            const { registry, model: current } = await host.modelContext(signal);
            const model =
              config?.model || config?.provider
                ? registry
                    .getAll()
                    .find(
                      (m) =>
                        (!config.provider || config.provider === m.provider) &&
                        (!config.model ||
                          config.model === m.id ||
                          config.model === `${m.provider}/${m.id}`),
                    )
                : current;
            if (!model) throw Error('No matching Roam model');
            stage = 'history';
            const key = options.senderKey;
            let history = histories.get(key);
            if (persistent && !history) {
              const saved = await document({ key }, signal);
              if (saved) {
                if (!Array.isArray(saved.messages)) throw Error('Invalid channel history');
                history = saved.messages;
              }
            }
            history ??= [];
            stage = 'attachment';
            const text = formatBridgePrompt(options.prompt).slice(0, 32000);
            const turn: Message = {
              role: 'user',
              content: [{ type: 'text', text }],
              timestamp: Date.now(),
            };
            let remaining = 6 * 1024 * 1024;
            for (const image of options.attachments?.slice(0, 8) ?? []) {
              if (image.type !== 'image') continue;
              signal.throwIfAborted();
              const file = await open(image.path, 'r');
              try {
                const stat = await file.stat();
                if (!stat.isFile() || stat.size > remaining) throw Error('Image too large');
                const data = Buffer.alloc(stat.size);
                if ((await file.read(data)).bytesRead !== stat.size)
                  throw Error('Incomplete image');
                remaining -= stat.size;
                if (Array.isArray(turn.content))
                  turn.content.push({
                    type: 'image',
                    mimeType: image.mimeType ?? 'image/png',
                    data: data.toString('base64'),
                  });
              } finally {
                await file.close();
              }
            }
            stage = 'model';
            const reply = await completeModelRequest(
              registry,
              model,
              { messages: [...history, turn] },
              { signal },
              {},
            );
            signal.throwIfAborted();
            const response = reply.content
              .map((c) => (c.type === 'text' ? c.text : ''))
              .join('')
              .slice(0, 16000);
            if (!response || reply.stopReason === 'error' || reply.stopReason === 'aborted')
              throw Error('No response');
            stage = 'history';
            const next: Message[] = [
              ...history.slice(-10),
              { ...turn, content: text },
              {
                role: 'assistant',
                content: [{ type: 'text', text: response }],
                provider: reply.provider,
                api: reply.api,
                model: reply.model,
                usage: reply.usage,
                stopReason: reply.stopReason,
                timestamp: reply.timestamp,
              },
            ];
            if (persistent && Buffer.byteLength(JSON.stringify(next)) > 2097152)
              throw Error('Channel history too large');
            const commit = async () => {
              histories.delete(key);
              if (persistent) {
                try {
                  await document({ key, value: { messages: next } }, AbortSignal.timeout(15000));
                  return;
                } catch {
                  console.error(
                    '[pi-channels] Delivered reply could not be saved. Keeping history in memory.',
                  );
                }
              }
              if (histories.size >= 64) histories.delete(histories.keys().next().value!);
              histories.set(key, next);
            };
            return { ok: true, response, commit };
          } catch {
            if (options.signal?.aborted) return { ok: false, response: '(aborted)' };
            if (deadline?.aborted) return { ok: false, response: 'Channel request timed out.' };
            console.error(`[pi-channels] ${stage} operation failed`);
            return { ok: false, response: failures[stage] };
          }
        };
        const prompt: ChannelPrompt = (options) => inSession(invoke, options);
        super(config, cwd, registry, prompt, async (key) => {
          if (persistent) await document({ key, value: null }, AbortSignal.timeout(15000));
          histories.delete(key);
        });
      }
    },
  );
}
