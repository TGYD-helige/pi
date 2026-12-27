import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { RoamProfile, WorkHost } from '@amaster.ai/pi-shared';
import { completeModelRequest } from '@amaster.ai/pi-shared/models';
import { resolveHome } from '@amaster.ai/pi-shared/settings';
import { ChannelBridge, type ChannelPrompt, formatBridgePrompt } from './bridge-core.js';
import { registerFeature as register } from './feature.js';
import { ChannelRegistry } from './registry.js';
import type { BridgeConfig } from './types.js';

export const profile = { models: true, selectModel: true, background: true } satisfies RoamProfile;

const failures = {
  model: 'Channel model request failed. Check the Roam model configuration.',
  attachment: 'Cannot read the channel attachment. Check the image and its size, then resend it.',
  history:
    'Cannot access channel history. Check the Work machine’s session database and disk space.',
};

type Message = Parameters<typeof completeModelRequest>[2]['messages'][number];

// WeCom replaces an existing socket when the same bot connects again.
// A per-bot SQLite lock is released by the OS even if Work is killed.
function claimWeCom(botId: string) {
  const dir = join(resolveHome(), 'roam', 'pi-channels');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(botId).digest('hex');
  const db = new DatabaseSync(join(dir, `wecom-${key}.sqlite`));
  try {
    db.exec('BEGIN EXCLUSIVE');
    return () => db.close();
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5)
      throw Error('Another Work session owns this WeCom bot. Close it and reload the channel.');
    throw error;
  }
}

// Each channel conversation has its own history. Never inject inbound channel messages into
// the owner's interactive conversation or grant them its workspace tools.
export function registerFeature(host: WorkHost) {
  register(
    host,
    class extends ChannelBridge {
      private database: DatabaseSync | undefined;
      private store() {
        if (this.database) return this.database;
        const dir = join(resolveHome(), 'roam', 'pi-channels');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const db = new DatabaseSync(join(dir, 'sessions.sqlite'));
        try {
          db.exec(
            'PRAGMA busy_timeout=1000;CREATE TABLE IF NOT EXISTS histories(sender TEXT PRIMARY KEY, messages TEXT NOT NULL)',
          );
          this.database = db;
          return db;
        } catch (error) {
          db.close();
          throw error;
        }
      }
      override stop() {
        super.stop();
        this.database?.close();
        this.database = undefined;
      }
      constructor(config: BridgeConfig | undefined, cwd: string, registry: ChannelRegistry) {
        const histories = new Map<string, Message[]>();
        const persistent = config?.persistSessions !== false;
        const scope = (key: string) =>
          createHash('sha256')
            .update(JSON.stringify([cwd, host.sessionId, key]))
            .digest('hex');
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
            const saved = persistent
              ? this.store()
                  .prepare(
                    'SELECT messages FROM histories WHERE sender=? AND length(cast(messages as blob))<=2097152',
                  )
                  .get(scope(key))
              : undefined;
            const history: Message[] = persistent
              ? saved
                ? JSON.parse(String(saved.messages))
                : []
              : (histories.get(key) ?? []);
            if (!Array.isArray(history)) throw Error('Invalid channel history');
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
            if (persistent) {
              const body = JSON.stringify(next);
              if (Buffer.byteLength(body) > 2097152) throw Error('Channel history too large');
              this.store()
                .prepare('INSERT OR REPLACE INTO histories VALUES(?,?)')
                .run(scope(key), body);
            } else {
              histories.delete(key);
              if (histories.size >= 64) histories.delete(histories.keys().next().value!);
              histories.set(key, next);
            }
            return { ok: true, response };
          } catch {
            if (options.signal?.aborted) return { ok: false, response: '(aborted)' };
            if (deadline?.aborted) return { ok: false, response: 'Channel request timed out.' };
            console.error(`[pi-channels] ${stage} operation failed`);
            return { ok: false, response: failures[stage] };
          }
        };
        super(config, cwd, registry, invoke, (key) => {
          if (persistent)
            this.store().prepare('DELETE FROM histories WHERE sender=?').run(scope(key));
          else histories.delete(key);
        });
      }
    },
    new ChannelRegistry(claimWeCom),
  );
}
