import { AsyncLocalStorage } from 'node:async_hooks';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ValidationError } from '@amaster.ai/pi-shared';
import * as lark from '@larksuiteoapi/node-sdk';
import type {
  AdapterConfig,
  ChannelAdapter,
  ChannelMessage,
  FeishuAdapterConfig,
  IncomingAttachment,
  OnIncomingMessage,
} from '../types.js';

import { buildFeishuPost, renderFeishuPlainText } from './feishu-render.js';

type ReceiveIdType = 'chat_id' | 'open_id' | 'user_id' | 'union_id' | 'email';
type FeishuEventMode = 'websocket' | 'http' | 'off';

type RawFeishuMessageEvent = {
  event_id?: string;
  tenant_key?: string;
  sender: {
    sender_id?: {
      union_id?: string;
      user_id?: string;
      open_id?: string;
    };
    sender_type?: string;
    tenant_key?: string;
  };
  message: {
    message_id: string;
    root_id?: string;
    parent_id?: string;
    create_time?: string;
    chat_id: string;
    thread_id?: string;
    chat_type: string;
    message_type: string;
    content: string;
    mentions?: Array<{
      key: string;
      id: {
        union_id?: string;
        user_id?: string;
        open_id?: string;
      };
      name?: string;
      tenant_key?: string;
    }>;
  };
};

type ParsedTextContent = {
  text: string;
};

type ParsedMessageContent = {
  text?: unknown;
  image_key?: unknown;
};

const MAX_FEISHU_IMAGE_BYTES = 20 * 1024 * 1024;
const FEISHU_IMAGE_TEMP_PREFIX = 'pi-channels-feishu-image-';
const sendSignal = new AsyncLocalStorage<AbortSignal>();

type FeishuApiResponse = {
  code?: number;
  msg?: string;
  data?: unknown;
};

type IncomingMention = {
  key?: string;
  name?: string;
  isBot?: boolean;
  openId?: string;
  userId?: string;
  id?: {
    union_id?: string;
    user_id?: string;
    open_id?: string;
  };
};

function asConfig(config: AdapterConfig): FeishuAdapterConfig {
  return config as FeishuAdapterConfig;
}

function requireString(value: unknown, name: string): string {
  if (typeof value === 'string' && value.trim()) return value;
  throw new Error(`Feishu adapter requires ${name}`);
}

function optionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function parseTextContent(content: string): ParsedTextContent {
  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    return { text: typeof parsed.text === 'string' ? parsed.text : '' };
  } catch {
    return { text: content };
  }
}

function parseMessageContent(content: string): ParsedMessageContent {
  try {
    const parsed = JSON.parse(content) as ParsedMessageContent;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function imageKeyFromContent(content: string): string | undefined {
  const imageKey = parseMessageContent(content).image_key;
  return typeof imageKey === 'string' && imageKey.trim() ? imageKey : undefined;
}

function headerString(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const record = headers as Record<string, unknown> & {
    get?: (key: string) => unknown;
  };
  const value = record[name] ?? record[name.toLowerCase()] ?? record.get?.(name);
  return typeof value === 'string' && value.trim() ? value : undefined;
}

async function downloadFeishuImage(
  client: lark.Client,
  messageId: string,
  fileKey: string,
): Promise<IncomingAttachment> {
  const response = await client.im.v1.messageResource.get({
    path: { message_id: messageId, file_key: fileKey },
    params: { type: 'image' },
  });
  const directory = await mkdtemp(join(tmpdir(), FEISHU_IMAGE_TEMP_PREFIX));
  const path = join(directory, 'image');
  try {
    let size = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > MAX_FEISHU_IMAGE_BYTES) {
          callback(new Error(`Feishu image exceeds ${MAX_FEISHU_IMAGE_BYTES} bytes`));
          return;
        }
        callback(null, chunk);
      },
    });
    await pipeline(response.getReadableStream(), limiter, createWriteStream(path));
    const bytes = (await stat(path)).size;
    if (bytes === 0) throw new Error('Feishu image resource is empty');
    const declaredMimeType = headerString(response.headers, 'content-type');
    return {
      type: 'image',
      path,
      ...(declaredMimeType?.startsWith('image/') ? { mimeType: declaredMimeType } : {}),
      size: bytes,
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function normalizeFeishuIncomingText(
  text: string,
  mentions: IncomingMention[] | undefined,
  cfg: FeishuAdapterConfig,
  mentionedBot: boolean,
): string {
  let cleaned = text.replace(/\u00a0/g, ' ').trim();
  cleaned = cleaned.replace(/^回复\s+[^:：]{1,80}[:：]\s*/u, '').trim();

  if (mentions?.length) {
    const botMentions = mentions.filter((mention) => isBotMention(mention, cfg));
    const leadingMentions = botMentions.length > 0 ? botMentions : mentionedBot ? mentions : [];
    cleaned = stripLeadingMentionTokens(cleaned, mentionTokens(leadingMentions));
  }

  if (mentionedBot) {
    cleaned = cleaned.replace(/^@[\p{L}\p{N}_\-.·]+(?:\s+|$)/u, '').trim();
  }

  return cleaned;
}

function isBotMention(mention: IncomingMention, cfg: FeishuAdapterConfig): boolean {
  if (mention.isBot) return true;
  const botOpenId = optionalNonEmptyString(cfg.botOpenId);
  if (!botOpenId) return false;
  return (
    mention.openId === botOpenId ||
    mention.userId === botOpenId ||
    mention.id?.open_id === botOpenId ||
    mention.id?.user_id === botOpenId ||
    mention.id?.union_id === botOpenId
  );
}

function mentionTokens(mentions: IncomingMention[]): string[] {
  const tokens = new Set<string>();
  for (const mention of mentions) {
    if (mention.key?.trim()) tokens.add(mention.key.trim());
    if (mention.name?.trim()) tokens.add(`@${mention.name.trim()}`);
  }
  return [...tokens].sort((a, b) => b.length - a.length);
}

function stripLeadingMentionTokens(text: string, tokens: string[]): string {
  let cleaned = text.trimStart();
  for (let i = 0; i < 8; i++) {
    const next = stripOneLeadingMentionToken(cleaned, tokens);
    if (next === cleaned) break;
    cleaned = next.trimStart();
  }
  return cleaned.trim();
}

function stripOneLeadingMentionToken(text: string, tokens: string[]): string {
  for (const token of tokens) {
    if (text === token) return '';
    if (text.startsWith(token) && /\s/u.test(text[token.length] ?? '')) {
      return text.slice(token.length);
    }
  }
  return text;
}

function resolveReceiveId(
  message: ChannelMessage,
  defaultType: ReceiveIdType,
): {
  receiveIdType: ReceiveIdType;
  receiveId: string;
} {
  const match = message.recipient.match(/^(chat_id|open_id|user_id|union_id|email):(.+)$/);
  if (!match) return { receiveIdType: defaultType, receiveId: message.recipient };
  return { receiveIdType: match[1] as ReceiveIdType, receiveId: match[2]! };
}

function resolveDomain(value: unknown): lark.Domain | string | undefined {
  if (!value) return undefined;
  if (value === 'feishu') return lark.Domain.Feishu;
  if (value === 'lark') return lark.Domain.Lark;
  if (typeof value === 'string') return value;
  return undefined;
}

function resolveAppType(value: unknown): lark.AppType | undefined {
  if (value === 'isv' || value === 'ISV') return lark.AppType.ISV;
  if (value === 'self_build' || value === 'selfBuild' || value === 'SelfBuild') {
    return lark.AppType.SelfBuild;
  }
  return undefined;
}

function resolveLoggerLevel(value: unknown): lark.LoggerLevel {
  if (value === 'debug') return lark.LoggerLevel.debug;
  if (value === 'info') return lark.LoggerLevel.info;
  if (value === 'warn') return lark.LoggerLevel.warn;
  if (value === 'trace') return lark.LoggerLevel.trace;
  return lark.LoggerLevel.error;
}

function createSdkLogger(
  log: ((event: string, data?: Record<string, unknown>, level?: string) => void) | undefined,
) {
  const emit = (level: string, msg: unknown[]) => {
    if (sendSignal.getStore()?.aborted) return;
    log?.('feishu-sdk', { message: msg.map(String).join(' ') }, level);
  };
  return {
    error: (...msg: unknown[]) => emit('ERROR', msg),
    warn: (...msg: unknown[]) => emit('WARN', msg),
    info: (...msg: unknown[]) => emit('INFO', msg),
    debug: (...msg: unknown[]) => emit('DEBUG', msg),
    trace: (...msg: unknown[]) => emit('TRACE', msg),
  };
}

function shouldAcceptMessage(
  msg: {
    chatId: string;
    senderId: string;
    chatType: string;
    mentionedBot: boolean;
  },
  cfg: FeishuAdapterConfig,
): boolean {
  const allowedChatIds = cfg.allowedChatIds;
  if (
    Array.isArray(allowedChatIds) &&
    allowedChatIds.length > 0 &&
    !allowedChatIds.includes(msg.chatId)
  ) {
    return false;
  }

  const allowedSenderIds = cfg.allowedSenderIds;
  if (
    Array.isArray(allowedSenderIds) &&
    allowedSenderIds.length > 0 &&
    !allowedSenderIds.includes(msg.senderId)
  ) {
    return false;
  }

  if ((cfg.respondToMentionsOnly ?? true) && msg.chatType === 'group' && !msg.mentionedBot) {
    return false;
  }

  return true;
}

function senderForMessage(chatId: string, threadId: string | undefined): string {
  return threadId ? `${chatId}:${threadId}` : chatId;
}

function objectStringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' && field.trim() ? field : undefined;
}

function ackReactionEmoji(cfg: FeishuAdapterConfig): string | null {
  if (cfg.ackReactionEmoji === false) return null;
  return optionalNonEmptyString(cfg.ackReactionEmoji) ?? 'OK';
}

export function createFeishuAdapter(
  config: AdapterConfig,
  context: {
    log?: (event: string, data?: Record<string, unknown>, level?: string) => void;
  } = {},
): ChannelAdapter {
  const cfg = asConfig(config);
  const appId = requireString(cfg.appId, 'appId');
  const appSecret = requireString(cfg.appSecret, 'appSecret');
  const defaultReceiveIdType = cfg.receiveIdType ?? 'chat_id';
  const eventMode = resolveEventMode(cfg);
  const logger = createSdkLogger(context.log);
  const loggerLevel = resolveLoggerLevel(cfg.loggerLevel);
  const domain = resolveDomain(cfg.domain);
  const appType = resolveAppType(cfg.appType);

  // The SDK's message methods omit signal. Scope it to this send, including
  // the token POST, without changing the SDK's shared HTTP defaults.
  const client = new lark.Client({
    get httpInstance(): lark.HttpInstance {
      const http = lark.defaultHttpInstance as lark.HttpInstance;
      const scoped = <D>(options?: lark.HttpRequestOptions<D>) => ({
        ...options,
        signal: sendSignal.getStore(),
      });
      return {
        ...http,
        request: (options) => http.request(scoped(options)),
        post: (url, data, options) => http.post(url, data, scoped(options)),
      };
    },
    appId,
    appSecret,
    logger,
    loggerLevel,
    source: 'amaster-pi-channels',
    ...(domain !== undefined ? { domain } : {}),
    ...(appType !== undefined ? { appType } : {}),
  });

  let channel: lark.LarkChannel | null = null;
  let server: Server | null = null;

  async function resolveChatName(chatId: string): Promise<string | undefined> {
    const chatApi = (
      client.im as unknown as {
        chat?: {
          get?: (args: { path: { chat_id: string } }) => Promise<unknown>;
        };
      }
    ).chat;
    if (!chatApi?.get) return undefined;
    try {
      const response = await chatApi.get({ path: { chat_id: chatId } });
      const code = (response as { code?: unknown }).code;
      if (code !== undefined && code !== 0) return undefined;
      const data = (response as { data?: unknown }).data;
      const chat =
        data && typeof data === 'object' ? (data as Record<string, unknown>).chat : undefined;
      return (
        objectStringField(data, 'name') ??
        objectStringField(chat, 'name') ??
        objectStringField(data, 'chat_name') ??
        objectStringField(chat, 'chat_name')
      );
    } catch (error) {
      context.log?.(
        'feishu-chat-name-fetch-failed',
        { chatId, error: error instanceof Error ? error.message : String(error) },
        'WARN',
      );
      return undefined;
    }
  }

  async function addAckReaction(messageId: string): Promise<void> {
    const emojiType = ackReactionEmoji(cfg);
    if (!emojiType) return;
    try {
      const response = (await client.request({
        url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
        method: 'POST',
        data: {
          reaction_type: {
            emoji_type: emojiType,
          },
        },
      })) as { data?: FeishuApiResponse };
      const body = response.data;
      if (body?.code !== undefined && body.code !== 0) {
        context.log?.(
          'feishu-ack-reaction-failed',
          { messageId, emojiType, code: body.code, msg: body.msg },
          'WARN',
        );
      }
    } catch (error) {
      context.log?.(
        'feishu-ack-reaction-failed',
        { messageId, emojiType, error: error instanceof Error ? error.message : String(error) },
        'WARN',
      );
    }
  }

  async function sendText(message: ChannelMessage, signal?: AbortSignal): Promise<void> {
    if (!message.text)
      throw new ValidationError(
        'The request was rejected before sending. The Feishu adapter requires text.',
      );
    const text = message.source ? `[${message.source}]\n${message.text}` : message.text;

    const replyToMessageId =
      typeof message.metadata?.messageId === 'string'
        ? message.metadata.messageId
        : typeof message.metadata?.replyToMessageId === 'string'
          ? message.metadata.replyToMessageId
          : undefined;
    const send = async (msgType: string, content: string) => {
      if (signal?.aborted) throw new Error('Feishu message send cancelled');
      try {
        if (replyToMessageId) {
          return await client.im.message.reply({
            path: { message_id: replyToMessageId },
            data: {
              msg_type: msgType,
              content,
              reply_in_thread: cfg.replyInThread ?? Boolean(message.metadata?.threadId),
            },
          });
        }
        const { receiveIdType, receiveId } = resolveReceiveId(message, defaultReceiveIdType);
        return await client.im.message.create({
          params: { receive_id_type: receiveIdType },
          data: { receive_id: receiveId, msg_type: msgType, content },
        });
      } catch (error) {
        signal?.throwIfAborted();
        const response = (
          error as { response?: { status?: unknown; data?: { code?: unknown } } } | null
        )?.response;
        // Explicit 4xx business errors mean rejection; transport/5xx delivery is ambiguous.
        if (
          typeof response?.status === 'number' &&
          response.status >= 400 &&
          response.status < 500 &&
          typeof response.data?.code === 'number' &&
          response.data.code !== 0
        ) {
          return { code: response.data.code };
        }
        context.log?.('feishu-send-failed', {}, 'ERROR');
        throw new Error('Feishu message request failed');
      }
    };

    const usePost =
      cfg.renderMode !== 'text' &&
      /(^ {0,3}(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>|---+\s*$))|[`*_~|]|\[[^\]]+\]\([^)]+\)/m.test(text);
    if (usePost) {
      const response = await send('post', JSON.stringify(buildFeishuPost(text)));
      if (response.code === 0) return;
      context.log?.('feishu-render-fallback', { code: response.code }, 'WARN');
    }
    const response = await send(
      'text',
      JSON.stringify({
        text: usePost ? renderFeishuPlainText(text) : text,
      }),
    );
    if (response.code !== 0) {
      throw new Error(
        `Feishu ${replyToMessageId ? 'reply' : 'send'} failed (code ${
          typeof response.code === 'number' ? response.code : 'unknown'
        })`,
      );
    }
  }

  async function downloadIncomingImages(
    messageId: string,
    text: string,
    resources: lark.ResourceDescriptor[],
  ): Promise<{ text: string; attachments: IncomingAttachment[] }> {
    const attachments: IncomingAttachment[] = [];
    let failed = false;
    for (const resource of resources) {
      if (resource.type !== 'image' || !resource.fileKey) continue;
      try {
        attachments.push(await downloadFeishuImage(client, messageId, resource.fileKey));
      } catch {
        failed = true;
        context.log?.('feishu-image-download-failed', { messageId }, 'ERROR');
      }
    }
    return {
      text: failed
        ? `${text}\n[Some images could not be downloaded. Ask the sender to resend them.]`.trim()
        : text,
      attachments,
    };
  }

  async function handleNormalizedMessage(
    msg: lark.NormalizedMessage,
    onMessage: OnIncomingMessage,
  ): Promise<void> {
    if (
      !shouldAcceptMessage(
        {
          chatId: msg.chatId,
          senderId: msg.senderId,
          chatType: msg.chatType,
          mentionedBot: msg.mentionedBot,
        },
        cfg,
      )
    ) {
      return;
    }

    if (
      msg.rawContentType !== 'text' &&
      msg.rawContentType !== 'post' &&
      msg.rawContentType !== 'image'
    ) {
      context.log?.('feishu-message-type-unsupported', { messageId: msg.messageId }, 'ERROR');
      return;
    }
    const incomingText = normalizeFeishuIncomingText(
      msg.content,
      msg.mentions,
      cfg,
      msg.mentionedBot,
    );
    const { text, attachments } = await downloadIncomingImages(
      msg.messageId,
      incomingText,
      msg.resources,
    );
    if (!text && attachments.length === 0) return;
    void addAckReaction(msg.messageId);
    const chatName = await resolveChatName(msg.chatId);

    void onMessage({
      adapter: 'feishu',
      sender: senderForMessage(msg.chatId, msg.threadId),
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      metadata: {
        messageId: msg.messageId,
        chatId: msg.chatId,
        ...(chatName ? { chatName } : {}),
        chatType: msg.chatType,
        senderId: msg.senderId,
        senderName: msg.senderName,
        threadId: msg.threadId,
        rootId: msg.rootId,
        replyToMessageId: msg.replyToMessageId,
        messageIdForReply: msg.messageId,
        rawContentType: msg.rawContentType,
      },
    });
  }

  async function handleRawMessage(
    data: RawFeishuMessageEvent,
    onMessage: OnIncomingMessage,
  ): Promise<void> {
    const parsed = parseTextContent(data.message.content);
    const imageKey =
      data.message.message_type === 'image' ? imageKeyFromContent(data.message.content) : undefined;
    const senderId =
      data.sender.sender_id?.open_id ??
      data.sender.sender_id?.user_id ??
      data.sender.sender_id?.union_id ??
      '';
    const mentionedBot =
      !cfg.botOpenId ||
      (data.message.mentions ?? []).some(
        (mention) =>
          mention.id.open_id === cfg.botOpenId ||
          mention.id.user_id === cfg.botOpenId ||
          mention.id.union_id === cfg.botOpenId,
      );

    if (
      !shouldAcceptMessage(
        {
          chatId: data.message.chat_id,
          senderId,
          chatType: data.message.chat_type,
          mentionedBot,
        },
        cfg,
      )
    ) {
      return;
    }

    if (
      data.message.message_type !== 'text' &&
      data.message.message_type !== 'image' &&
      data.message.message_type !== 'post'
    ) {
      context.log?.(
        'feishu-message-type-unsupported',
        { messageId: data.message.message_id },
        'ERROR',
      );
      return;
    }
    const post =
      data.message.message_type === 'post'
        ? await lark.normalize(
            {
              sender: { ...data.sender, sender_id: data.sender.sender_id ?? {} },
              message: {
                ...data.message,
                chat_type: data.message.chat_type === 'group' ? 'group' : 'p2p',
              },
            },
            { botIdentity: { openId: cfg.botOpenId ?? '', name: '' } },
          )
        : undefined;
    const rawText = post?.content ?? (imageKey ? `![image](${imageKey})` : parsed.text);
    const { text, attachments } = await downloadIncomingImages(
      data.message.message_id,
      normalizeFeishuIncomingText(rawText, data.message.mentions, cfg, mentionedBot),
      post?.resources ?? (imageKey ? [{ type: 'image', fileKey: imageKey }] : []),
    );
    if (!text && attachments.length === 0) return;

    void addAckReaction(data.message.message_id);

    void onMessage({
      adapter: 'feishu',
      sender: senderForMessage(data.message.chat_id, data.message.thread_id),
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      metadata: {
        eventId: data.event_id,
        tenantKey: data.tenant_key,
        messageId: data.message.message_id,
        replyToMessageId: data.message.message_id,
        chatId: data.message.chat_id,
        chatType: data.message.chat_type,
        threadId: data.message.thread_id,
        rootId: data.message.root_id,
        senderId: data.sender.sender_id,
      },
    });
  }

  async function start(onMessage: OnIncomingMessage): Promise<void> {
    if (eventMode === 'off') return;

    if (eventMode === 'websocket') {
      if (channel) return;
      const opening = lark.createLarkChannel({
        appId,
        appSecret,
        transport: 'websocket',
        logger,
        loggerLevel,
        source: 'amaster-pi-channels',
        includeRawEvent: true,
        ...(domain !== undefined ? { domain } : {}),
        policy: {
          requireMention: cfg.respondToMentionsOnly ?? true,
          respondToMentionAll: cfg.respondToMentionAll ?? false,
          ...(Array.isArray(cfg.allowedChatIds) && cfg.allowedChatIds.length > 0
            ? { groupAllowlist: cfg.allowedChatIds }
            : {}),
          ...(cfg.dmMode ? { dmMode: cfg.dmMode } : {}),
          ...(Array.isArray(cfg.dmAllowlist) && cfg.dmAllowlist.length > 0
            ? { dmAllowlist: cfg.dmAllowlist }
            : {}),
        },
        ...(cfg.handshakeTimeoutMs ? { handshakeTimeoutMs: cfg.handshakeTimeoutMs } : {}),
        ...(cfg.wsPingTimeoutSeconds
          ? { wsConfig: { pingTimeout: cfg.wsPingTimeoutSeconds } }
          : {}),
      });
      opening.on('message', (msg) => {
        void handleNormalizedMessage(msg, onMessage);
      });
      opening.on('error', (error) => {
        context.log?.('feishu-channel-error', { error: error.message, code: error.code }, 'ERROR');
      });
      try {
        await opening.connect();
        channel = opening;
      } catch (error) {
        // The SDK's disconnect() is a no-op before the first successful handshake.
        opening.rawWsClient?.close({ force: true });
        throw error;
      }
      return;
    }

    if (server) return;
    const incoming = cfg.incoming ?? {};
    if (!optionalNonEmptyString(cfg.encryptKey)) {
      throw new Error('Feishu HTTP mode requires encryptKey for event signature verification');
    }
    const host = incoming.host ?? '127.0.0.1';
    const port = incoming.port ?? 8787;
    const path = incoming.path ?? '/feishu/events';
    const dispatcher = new lark.EventDispatcher({
      logger,
      loggerLevel,
      ...(optionalNonEmptyString(cfg.verificationToken)
        ? { verificationToken: cfg.verificationToken }
        : {}),
      ...(optionalNonEmptyString(cfg.encryptKey) ? { encryptKey: cfg.encryptKey } : {}),
    }).register({
      'im.message.receive_v1': async (data: RawFeishuMessageEvent) => {
        await handleRawMessage(data, onMessage);
      },
    });
    const handler = lark.adaptDefault(path, dispatcher, { autoChallenge: true });
    const listener = createServer((request, response) => {
      void handler(request, response);
    });
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(port, host, () => {
        listener.off('error', reject);
        resolve();
      });
    });
    server = listener;
  }

  return {
    direction: eventMode === 'off' ? 'outgoing' : 'bidirectional',
    send: (message, signal) =>
      signal ? sendSignal.run(signal, sendText, message, signal) : sendText(message),
    start,
    async stop(): Promise<void> {
      if (channel) {
        await channel.disconnect();
        channel = null;
      }
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
        server = null;
      }
    },
  };
}

function resolveEventMode(cfg: FeishuAdapterConfig): FeishuEventMode {
  if (cfg.eventMode === 'http' || cfg.eventMode === 'websocket' || cfg.eventMode === 'off') {
    return cfg.eventMode;
  }
  if (cfg.incoming?.enabled) return 'http';
  return 'websocket';
}
