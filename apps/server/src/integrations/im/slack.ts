import { type Locale, redactPostText } from '@cairn/shared';
import { App, LogLevel, SocketModeReceiver, webApi } from '@slack/bolt';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { chunkMarkdownCodeFenceSafe } from './chunking.js';
import { asSendError, classifyHttpSendError, ImSendError, scrubSecrets } from './errors.js';
import type {
  ImAdapter,
  ImCardMessageRef,
  ImConnectionHandlers,
  ImEnv,
  ImOutboundMessage,
} from './types.js';

const SECTION_TEXT_MAX_CHARS = 3000;
const MESSAGE_MAX_BLOCKS = 50;
const MESSAGE_MAX_BLOCK_CHARS = 12000;
const MESSAGE_MAX_FALLBACK_CHARS = 40_000;
const FILE_MAX_BYTES = 10 * 1024 * 1024;
const APP_TOKEN_PREFIX = 'xapp-';
const BOT_TOKEN_PREFIX = 'xoxb-';
const BUTTON_TEXT_MAX_CHARS = 75;
const AUTH_ERRORS = new Set([
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'token_expired',
  'account_inactive',
]);
const FATAL_OPEN_ERRORS: readonly string[] = [
  'missing_scope',
  'not_allowed_token_type',
  'invalid_app_token',
  'link_disabled',
];
const PERMANENT_ERRORS = new Set(['channel_not_found', 'is_archived', 'msg_too_long', 'no_text']);

export interface SlackFile {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
  url_private_download?: string;
}

export interface SlackMessageEvent {
  type?: string;
  subtype?: string;
  channel?: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts?: string;
  files?: SlackFile[];
}

export interface SlackBlockActionPayload {
  user?: { id?: string };
  channel?: { id?: string };
  container?: { channel_id?: string; message_ts?: string };
  message?: { ts?: string; text?: string };
}

type SlackBlocks = Extract<
  Parameters<InstanceType<typeof webApi.WebClient>['chat']['postMessage']>[0],
  { blocks?: unknown }
>['blocks'];

export interface SlackChatPostMessageArgs {
  channel: string;
  text: string;
  blocks?: SlackBlocks;
  parse?: 'none' | 'full';
  link_names?: boolean;
  mrkdwn?: boolean;
  unfurl_links?: boolean;
  unfurl_media?: boolean;
}

export interface SlackChatUpdateArgs extends SlackChatPostMessageArgs {
  ts: string;
}

export interface SlackWebClientLike {
  auth: {
    test(): Promise<{
      ok?: boolean;
      url?: string;
      team?: string;
      user?: string;
      team_id?: string;
      user_id?: string;
    }>;
  };
  users: {
    info(args: { user: string }): Promise<{
      user?: {
        name?: string;
        real_name?: string;
        profile?: { display_name?: string; real_name?: string };
      };
    }>;
  };
  chat: {
    postMessage(args: SlackChatPostMessageArgs): Promise<{ ts?: string }>;
    update(args: SlackChatUpdateArgs): Promise<unknown>;
    delete(args: { channel: string; ts: string }): Promise<unknown>;
  };
  reactions: {
    add(args: { channel: string; timestamp: string; name: string }): Promise<unknown>;
    remove(args: { channel: string; timestamp: string; name: string }): Promise<unknown>;
  };
}

export interface SlackReceiverClientLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface SlackBoltAppLike {
  client: SlackWebClientLike;
  event(eventName: 'message', handler: (args: { event: SlackMessageEvent }) => Promise<void>): void;
  action(
    actionId: RegExp,
    handler: (args: {
      ack: () => Promise<void>;
      body: SlackBlockActionPayload;
      action: { action_id?: string; value?: string };
    }) => Promise<void>,
  ): void;
  start(): Promise<unknown>;
  stop(): Promise<unknown>;
}

export interface SlackBoltDeps {
  createClient?(botToken: string): SlackWebClientLike;
  createApp?(opts: { appToken: string; botToken: string }): {
    app: SlackBoltAppLike;
    receiverClient?: SlackReceiverClientLike;
  };
}

function slackErrorInfo(err: unknown): {
  status: number;
  code: string | undefined;
  retryAfterMs: number | undefined;
  message: string;
} {
  if (err !== null && typeof err === 'object') {
    const rec = err as {
      statusCode?: unknown;
      code?: unknown;
      retryAfter?: unknown;
      data?: { error?: unknown };
      message?: unknown;
    };
    const status = typeof rec.statusCode === 'number' ? rec.statusCode : 0;
    const dataError = typeof rec.data?.error === 'string' ? rec.data.error : undefined;
    const retryAfterMs =
      typeof rec.retryAfter === 'number' && Number.isFinite(rec.retryAfter)
        ? rec.retryAfter * 1000
        : undefined;
    const message =
      typeof rec.message === 'string' && rec.message !== ''
        ? rec.message
        : (dataError ?? String(err));
    return { status, code: dataError, retryAfterMs, message };
  }
  return { status: 0, code: undefined, retryAfterMs: undefined, message: String(err) };
}

function isAuthFailure(err: unknown): boolean {
  const info = slackErrorInfo(err);
  return (
    (info.code !== undefined && AUTH_ERRORS.has(info.code)) ||
    info.status === 401 ||
    info.status === 403 ||
    AUTH_ERRORS.has(info.message)
  );
}

function isFatalOpenError(err: unknown): boolean {
  const info = slackErrorInfo(err);
  return (
    (info.code !== undefined && FATAL_OPEN_ERRORS.includes(info.code)) ||
    FATAL_OPEN_ERRORS.some((code) => info.message.includes(code))
  );
}

function toSendError(err: unknown, ...secrets: string[]): ImSendError {
  if (err instanceof ImSendError) return err;
  const info = slackErrorInfo(err);
  if (info.status !== 0 || info.code !== undefined || info.retryAfterMs !== undefined) {
    return classifyHttpSendError({
      status: info.status,
      detail: scrubSecrets(info.message, ...secrets),
      retryAfterMs: info.retryAfterMs,
      authExpired: isAuthFailure(err),
      rateLimited: info.code === 'ratelimited' || info.status === 429,
      permanent: info.code !== undefined && PERMANENT_ERRORS.has(info.code),
    });
  }
  return asSendError(err);
}

function workspaceLabel(auth: { team?: string; url?: string }): string {
  if (typeof auth.team === 'string' && auth.team !== '') return auth.team;
  if (typeof auth.url === 'string') {
    try {
      return new URL(auth.url).hostname.split('.')[0] ?? 'Slack workspace';
    } catch {
      return 'Slack workspace';
    }
  }
  return 'Slack workspace';
}

function displayName(info: {
  user?: {
    name?: string;
    real_name?: string;
    profile?: { display_name?: string; real_name?: string };
  };
}): string | null {
  const profile = info.user?.profile;
  const name = profile?.display_name ?? info.user?.real_name ?? profile?.real_name;
  if (typeof name === 'string' && name !== '') return name;
  return typeof info.user?.name === 'string' && info.user.name !== '' ? info.user.name : null;
}

function buttonText(label: string): string {
  let text = '';
  let count = 0;
  for (const point of label) {
    text += point;
    if (++count === BUTTON_TEXT_MAX_CHARS) break;
  }
  return text;
}

function actionBlocks(buttons: ImOutboundMessage['buttons']): NonNullable<SlackBlocks> {
  if (buttons === undefined || buttons.length === 0) return [];
  return buttons.map((row, rowIndex) => ({
    type: 'actions',
    elements: row.map((button, colIndex) => ({
      type: 'button',
      text: {
        type: 'plain_text',
        text: buttonText(button.label),
      },
      value: button.value,
      action_id: `cairn-${rowIndex}-${colIndex}`,
    })),
  }));
}

function escapeText(part: string): string {
  return part.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
const FALLBACK_TEXT_MAX_CHARS = 4_000;

function* plainPieces(text: string, limit: number): Generator<string> {
  let piece = '';
  for (const { segment } of GRAPHEMES.segment(text)) {
    const units = segment.length <= limit ? [segment] : [...segment];
    for (const unit of units) {
      if (piece !== '' && piece.length + unit.length > limit) {
        yield piece;
        piece = '';
      }
      piece += unit;
    }
  }
  if (piece !== '') yield piece;
}

function plainSection(text: string): {
  type: 'section';
  text: { type: 'plain_text'; text: string };
} {
  return { type: 'section', text: { type: 'plain_text', text } };
}

function fallbackText(text: string): string {
  let out = '';
  for (const { segment } of GRAPHEMES.segment(text)) {
    const escaped = escapeText(segment);
    if (out.length + escaped.length > FALLBACK_TEXT_MAX_CHARS) break;
    out += escaped;
  }
  return out;
}

const HTTP_DESTINATION = /^https?:\/\//i;
const LINK_NODE_TYPES = new Set(['link', 'image', 'definition']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function markdownSafe(text: string): boolean {
  let root: unknown;
  try {
    root = fromMarkdown(text, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    });
  } catch {
    return false;
  }
  const stack: unknown[] = [];
  if (isRecord(root) && Array.isArray(root.children)) {
    stack.push(...root.children);
  }
  while (stack.length > 0) {
    const node = stack.pop();
    if (!isRecord(node)) continue;
    if (
      typeof node.type === 'string' &&
      LINK_NODE_TYPES.has(node.type) &&
      (typeof node.url !== 'string' || !HTTP_DESTINATION.test(node.url))
    ) {
      return false;
    }
    if (Array.isArray(node.children)) stack.push(...node.children);
  }
  return true;
}

export function slackCardBlocks({ text, buttons }: Pick<ImOutboundMessage, 'text' | 'buttons'>) {
  if (text.length > MESSAGE_MAX_FALLBACK_CHARS) return null;
  if (text.trim() === '') return null;
  if (escapeText(text).length > MESSAGE_MAX_FALLBACK_CHARS) return null;
  const actions = actionBlocks(buttons);
  const maxSections = MESSAGE_MAX_BLOCKS - actions.length;
  if (maxSections <= 0 || text.length > SECTION_TEXT_MAX_CHARS * maxSections) return null;
  const pieces = Array.from(plainPieces(text, SECTION_TEXT_MAX_CHARS));
  if (pieces.length > maxSections) return null;
  return [...pieces.map(plainSection), ...actions];
}

export function shortenedSlackCard({
  text,
  buttons,
}: Pick<ImOutboundMessage, 'text' | 'buttons'>): {
  text: string;
  blocks: NonNullable<SlackBlocks>;
} | null {
  const actions = actionBlocks(buttons);
  if (actions.length === 0 || actions.length >= MESSAGE_MAX_BLOCKS) return null;
  if (text.trim() === '') {
    const fallback = (buttons ?? [])
      .flat()
      .map((button) => button.label)
      .join(' / ')
      .slice(0, FALLBACK_TEXT_MAX_CHARS);
    return { text: fallback, blocks: actions };
  }
  const limit = SECTION_TEXT_MAX_CHARS - 1;
  const [first] = plainPieces(text, limit);
  const clipped = first === undefined ? '' : text.length > limit ? `${first}…` : first;
  return {
    text: clipped,
    blocks: [
      ...Array.from(plainPieces(clipped, SECTION_TEXT_MAX_CHARS)).map(plainSection),
      ...actions,
    ],
  };
}

function wrapSlackWebClient(client: InstanceType<typeof webApi.WebClient>): SlackWebClientLike {
  return {
    auth: { test: () => client.auth.test() },
    users: { info: (args) => client.users.info(args) },
    chat: {
      postMessage: (args) =>
        client.chat.postMessage(
          args.blocks !== undefined
            ? {
                channel: args.channel,
                text: args.text,
                blocks: args.blocks,
              }
            : {
                channel: args.channel,
                text: args.text,
                ...(args.parse !== undefined ? { parse: args.parse } : {}),
                ...(args.link_names !== undefined ? { link_names: args.link_names } : {}),
                ...(args.mrkdwn !== undefined ? { mrkdwn: args.mrkdwn } : {}),
                ...(args.unfurl_links !== undefined ? { unfurl_links: args.unfurl_links } : {}),
                ...(args.unfurl_media !== undefined ? { unfurl_media: args.unfurl_media } : {}),
              },
        ),
      update: (args) =>
        client.chat.update(
          args.blocks !== undefined
            ? {
                channel: args.channel,
                ts: args.ts,
                text: args.text,
                blocks: args.blocks,
              }
            : {
                channel: args.channel,
                ts: args.ts,
                text: args.text,
                ...(args.parse !== undefined ? { parse: args.parse } : {}),
                ...(args.link_names !== undefined ? { link_names: args.link_names } : {}),
                ...(args.mrkdwn !== undefined ? { mrkdwn: args.mrkdwn } : {}),
                ...(args.unfurl_links !== undefined ? { unfurl_links: args.unfurl_links } : {}),
                ...(args.unfurl_media !== undefined ? { unfurl_media: args.unfurl_media } : {}),
              },
        ),
      delete: (args) => client.chat.delete(args),
    },
    reactions: {
      add: (args) => client.reactions.add(args),
      remove: (args) => client.reactions.remove(args),
    },
  };
}

function defaultCreateClient(botToken: string): SlackWebClientLike {
  return wrapSlackWebClient(
    new webApi.WebClient(botToken, {
      logLevel: LogLevel.ERROR,
      retryConfig: { retries: 0 },
    }),
  );
}

function defaultCreateApp(opts: { appToken: string; botToken: string }): {
  app: SlackBoltAppLike;
  receiverClient?: SlackReceiverClientLike;
} {
  const receiver = new SocketModeReceiver({
    appToken: opts.appToken,
    logLevel: LogLevel.ERROR,
  });
  const app = new App({
    token: opts.botToken,
    receiver,
    logLevel: LogLevel.ERROR,
    clientOptions: { retryConfig: { retries: 0 } },
  });
  return {
    app: {
      client: wrapSlackWebClient(app.client),
      event: (eventName, handler) => {
        app.event(eventName, async (args) => {
          await handler({ event: args.event as SlackMessageEvent });
        });
      },
      action: (actionId, handler) => {
        app.action(actionId, async (args) => {
          const actionObj: Record<string, unknown> = isRecord(args.action) ? args.action : {};
          await handler({
            ack: args.ack,
            body: isRecord(args.body) ? (args.body as SlackBlockActionPayload) : {},
            action: {
              ...(typeof actionObj.action_id === 'string'
                ? { action_id: actionObj.action_id }
                : {}),
              ...(typeof actionObj.value === 'string' ? { value: actionObj.value } : {}),
            },
          });
        });
      },
      start: () => app.start(),
      stop: () => app.stop(),
    },
    receiverClient: {
      on: (event, listener) => receiver.client.on(event, listener),
    },
  };
}

export function createSlackAdapter(boltDeps: SlackBoltDeps = {}): ImAdapter {
  const createClient = boltDeps.createClient ?? defaultCreateClient;
  const createApp = boltDeps.createApp ?? defaultCreateApp;

  return {
    platform: 'slack',

    async check(fields) {
      const appToken = (fields.appToken ?? '').trim();
      if (!appToken.startsWith(APP_TOKEN_PREFIX)) {
        return { ok: false, reason: 'appToken does not look like a Slack app-level token' };
      }
      const botToken = (fields.botToken ?? '').trim();
      if (!botToken.startsWith(BOT_TOKEN_PREFIX)) {
        return { ok: false, reason: 'botToken does not look like a Slack bot token' };
      }
      try {
        const client = createClient(botToken);
        const auth = await client.auth.test();
        return { ok: true, accountLabel: workspaceLabel(auth) };
      } catch (err) {
        return {
          ok: false,
          reason: scrubSecrets(slackErrorInfo(err).message, appToken, botToken),
        };
      }
    },

    async connect(
      fields,
      handlers: ImConnectionHandlers,
      env: ImEnv,
      _ctx?: { connId: string; locale?: Locale },
    ) {
      const appToken = (fields.appToken ?? '').trim();
      const botToken = (fields.botToken ?? '').trim();
      if (appToken === '') throw new Error('slack connection missing appToken');
      if (botToken === '') throw new Error('slack connection missing botToken');

      let stopped = false;
      let readyOnce = false;
      let botUserId = '';
      const stopping = new AbortController();
      const nameLookups = new Map<string, Promise<string | null>>();

      const { app, receiverClient } = createApp({ appToken, botToken });

      const senderName = (user: string): Promise<string | null> => {
        const pending = nameLookups.get(user);
        if (pending !== undefined) return pending;
        const lookup = app.client.users
          .info({ user })
          .then((info) => displayName(info))
          .catch(() => null);
        nameLookups.set(user, lookup);
        return lookup;
      };

      const slackFile = async (file: SlackFile): Promise<string | null> => {
        const url = file.url_private_download;
        if (typeof url !== 'string' || url === '') return null;
        if (file.size !== undefined && file.size > FILE_MAX_BYTES) return null;
        let res: Response;
        try {
          res = await env.fetch(url, {
            headers: { authorization: `Bearer ${botToken}` },
            signal: stopping.signal,
          });
        } catch {
          return null;
        }
        if (!res.ok) return null;
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length > FILE_MAX_BYTES) return null;
        return bytes.toString('base64');
      };

      app.event('message', async ({ event }) => {
        if (stopped) return;
        if (event.channel_type !== 'im') return;
        if (event.user === undefined || event.bot_id !== undefined) return;
        if (event.subtype !== undefined && event.subtype !== 'file_share') return;
        const channel = event.channel ?? '';
        const ts = event.ts ?? '';
        const text = (event.text ?? '').trim();
        if (channel === '' || ts === '') return;
        if (botUserId !== '' && event.user === botUserId) return;
        const rawFiles = event.files ?? [];
        const files =
          event.subtype === 'file_share' && rawFiles.length > 0
            ? await Promise.all(
                rawFiles.map(async (file, index) => ({
                  name: file.name ?? `slack-file-${index}`,
                  mimeType: file.mimetype ?? null,
                  dataBase64: await slackFile(file),
                })),
              )
            : [];
        if (text === '' && files.length === 0) return;
        const name = await senderName(event.user);
        if (stopped) return;
        handlers.onMessage({
          chat: { key: channel, kind: 'direct', title: null },
          sender: { id: event.user, name },
          text,
          images: [],
          files,
          messageId: ts,
          mentioned: false,
        });
      });

      app.action(/^cairn-/, async ({ ack, body, action }) => {
        await ack().catch(() => undefined);
        if (stopped) return;
        const userId = body.user?.id;
        const channelId = body.channel?.id ?? body.container?.channel_id;
        const messageTs = body.message?.ts ?? body.container?.message_ts;
        const messageText = body.message?.text;
        if (userId === undefined || channelId === undefined) return;
        if (botUserId !== '' && userId === botUserId) return;
        if (typeof action.value !== 'string' || action.value === '') return;
        const cardMessage =
          typeof messageTs === 'string' && messageTs !== ''
            ? {
                chatKey: channelId,
                messageRef: messageTs,
                ...(typeof messageText === 'string' && messageText !== ''
                  ? { text: messageText }
                  : {}),
              }
            : undefined;
        handlers.onAction?.({
          chat: { key: channelId, kind: 'direct', title: null },
          sender: { id: userId, name: null },
          value: action.value,
          messageId: `slack-ia:${messageTs ?? Date.now()}:${action.action_id ?? '0'}`,
          ...(cardMessage !== undefined ? { cardMessage } : {}),
        });
      });

      const handleSocketError = (err: unknown) => {
        if (stopped) return;
        const detail = scrubSecrets(slackErrorInfo(err).message, appToken, botToken);
        if (isAuthFailure(err)) {
          handlers.onStatus('expired', detail);
          return;
        }
        if (isFatalOpenError(err)) {
          handlers.onStatus('error', detail);
          return;
        }
        handlers.onStatus(readyOnce ? 'degraded' : 'connecting', detail);
      };

      if (receiverClient !== undefined) {
        receiverClient.on('connected', () => {
          if (stopped) return;
          readyOnce = true;
          handlers.onStatus('ready');
        });
        receiverClient.on('reconnecting', () => {
          if (stopped) return;
          handlers.onStatus(readyOnce ? 'degraded' : 'connecting', 'reconnecting');
        });
        receiverClient.on('disconnected', (err) => {
          if (stopped) return;
          if (isFatalOpenError(err)) {
            handlers.onStatus(
              'error',
              scrubSecrets(slackErrorInfo(err).message, appToken, botToken),
            );
            return;
          }
          handlers.onStatus(readyOnce ? 'degraded' : 'connecting', 'disconnected');
        });
        receiverClient.on('unable_to_socket_mode_start', handleSocketError);
        receiverClient.on('error', handleSocketError);
      }

      handlers.onStatus('connecting');

      const startup = (async () => {
        try {
          const auth = await app.client.auth.test();
          if (stopped) return;
          botUserId = auth.user_id ?? '';
          await app.start();
          if (stopped) return;
          if (receiverClient === undefined) {
            readyOnce = true;
            handlers.onStatus('ready');
          }
        } catch (err) {
          if (stopped) return;
          const detail = scrubSecrets(slackErrorInfo(err).message, appToken, botToken);
          if (isAuthFailure(err)) handlers.onStatus('expired', detail);
          else if (isFatalOpenError(err)) handlers.onStatus('error', detail);
          else handlers.onStatus('degraded', detail);
        }
      })();

      const singleTextBody = (chatKey: string, text: string): SlackChatPostMessageArgs | null => {
        const escaped = escapeText(text);
        if (
          escaped.length <= MESSAGE_MAX_BLOCK_CHARS &&
          markdownSafe(text) &&
          markdownSafe(escaped)
        ) {
          return {
            channel: chatKey,
            text: fallbackText(text),
            parse: 'none',
            link_names: false,
            mrkdwn: false,
            unfurl_links: false,
            unfurl_media: false,
            blocks: [{ type: 'markdown', text: escaped }],
          };
        }
        const pieces = Array.from(plainPieces(text, SECTION_TEXT_MAX_CHARS));
        if (pieces.length > MESSAGE_MAX_BLOCKS) return null;
        return {
          channel: chatKey,
          text: fallbackText(pieces.join('')),
          parse: 'none',
          link_names: false,
          mrkdwn: false,
          unfurl_links: false,
          unfurl_media: false,
          blocks: pieces.map(plainSection),
        };
      };

      return {
        send: async (rawMsg: ImOutboundMessage): Promise<void> => {
          if (stopped) throw new ImSendError('permanent', 'slack connection is stopped');
          const msg: ImOutboundMessage = {
            ...rawMsg,
            text: redactPostText(rawMsg.text),
            ...(rawMsg.buttons === undefined
              ? {}
              : {
                  buttons: rawMsg.buttons.map((row) =>
                    row.map((btn) => ({ ...btn, label: redactPostText(btn.label) })),
                  ),
                }),
          };
          const post = async (body: SlackChatPostMessageArgs): Promise<void> => {
            try {
              await app.client.chat.postMessage(body);
            } catch (err) {
              throw toSendError(err, appToken, botToken);
            }
          };
          const postText = async (text: string): Promise<void> => {
            if (text.trim() === '') return;
            const single = singleTextBody(msg.chatKey, text);
            if (single !== null) {
              await post(single);
              return;
            }
            const chunks = chunkMarkdownCodeFenceSafe(
              text,
              SECTION_TEXT_MAX_CHARS * MESSAGE_MAX_BLOCKS,
            );
            for (const part of chunks) {
              const pieces = Array.from(plainPieces(part, SECTION_TEXT_MAX_CHARS));
              for (let at = 0; at < pieces.length; at += MESSAGE_MAX_BLOCKS) {
                const group = pieces.slice(at, at + MESSAGE_MAX_BLOCKS);
                await post({
                  channel: msg.chatKey,
                  text: fallbackText(group.join('')),
                  parse: 'none',
                  link_names: false,
                  mrkdwn: false,
                  unfurl_links: false,
                  unfurl_media: false,
                  blocks: group.map(plainSection),
                });
              }
            }
          };
          const carded = msg.buttons !== undefined && msg.buttons.length > 0;
          if (carded) {
            const blocks = slackCardBlocks(msg);
            if (blocks !== null) {
              await post({
                channel: msg.chatKey,
                text: escapeText(msg.text),
                unfurl_links: false,
                unfurl_media: false,
                mrkdwn: false,
                parse: 'none',
                blocks,
              });
              return;
            }
            await postText(msg.text);
            const shortened = shortenedSlackCard(msg);
            if (shortened !== null) {
              await post({
                channel: msg.chatKey,
                text: escapeText(shortened.text),
                parse: 'none',
                link_names: false,
                mrkdwn: false,
                unfurl_links: false,
                unfurl_media: false,
                blocks: shortened.blocks,
              });
            }
            return;
          }
          await postText(msg.text);
        },
        react: async (
          chatKey: string,
          messageRef: string,
          emoji: string,
          action: 'add' | 'remove',
        ): Promise<void> => {
          if (stopped || messageRef === '') return;
          if (action === 'add') {
            await app.client.reactions.add({
              channel: chatKey,
              timestamp: messageRef,
              name: emoji,
            });
          } else {
            await app.client.reactions.remove({
              channel: chatKey,
              timestamp: messageRef,
              name: emoji,
            });
          }
        },
        postStatus: async (chatKey: string, rawText: string): Promise<ImCardMessageRef | null> => {
          const text = redactPostText(rawText);
          if (stopped || text.trim() === '') return null;
          try {
            const res = await app.client.chat.postMessage({
              channel: chatKey,
              text,
              parse: 'none',
              link_names: false,
              mrkdwn: false,
              unfurl_links: false,
              unfurl_media: false,
            });
            return typeof res.ts === 'string' && res.ts !== ''
              ? { chatKey, messageRef: res.ts, text }
              : null;
          } catch {
            return null;
          }
        },
        replaceStatus: async (ref: ImCardMessageRef, msg: ImOutboundMessage): Promise<boolean> => {
          if (stopped || (msg.buttons !== undefined && msg.buttons.length > 0)) return false;
          const body = singleTextBody(ref.chatKey, redactPostText(msg.text));
          if (body === null) return false;
          try {
            await app.client.chat.update({ ...body, ts: ref.messageRef });
            return true;
          } catch {
            return false;
          }
        },
        clearStatus: async (ref: ImCardMessageRef): Promise<void> => {
          if (stopped) return;
          try {
            await app.client.chat.delete({ channel: ref.chatKey, ts: ref.messageRef });
          } catch (err) {
            console.warn('[im-slack] failed to delete status message', {
              channel: ref.chatKey,
              ts: ref.messageRef,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        },
        settleCard: async (ref: ImCardMessageRef, rawSummary: string): Promise<void> => {
          if (stopped) return;
          const summary = redactPostText(rawSummary);
          const baseText = redactPostText(ref.text?.trim() ?? '');
          const sections =
            baseText === ''
              ? []
              : Array.from(plainPieces(baseText, SECTION_TEXT_MAX_CHARS))
                  .slice(0, MESSAGE_MAX_BLOCKS - 1)
                  .map(plainSection);
          const blocks = [
            ...sections,
            { type: 'context', elements: [{ type: 'plain_text', text: summary }] },
          ];
          const text = baseText === '' ? summary : `${baseText}\n\n${summary}`;
          try {
            await app.client.chat.update({
              channel: ref.chatKey,
              ts: ref.messageRef,
              text: fallbackText(text),
              blocks,
            });
          } catch (err) {
            console.warn('[im-slack] failed to settle card message', {
              channel: ref.chatKey,
              ts: ref.messageRef,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        },
        stop: async (): Promise<void> => {
          if (stopped) return;
          stopped = true;
          stopping.abort();
          await app.stop().catch(() => undefined);
          void startup.catch(() => undefined);
        },
      };
    },
  };
}
