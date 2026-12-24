import { createDecipheriv, randomBytes } from 'node:crypto';
import { redactPostText } from '@cairn/shared';
import { chunkMarkdownCodeFenceSafe } from './chunking.js';
import { asSendError, ImSendError, sleepAbortable } from './errors.js';
import type {
  ImAdapter,
  ImConnectionHandlers,
  ImEnv,
  ImInboundFile,
  ImInboundMessage,
  ImOutboundMessage,
} from './types.js';

export type { ImConnectionHandlers, ImEnv, ImInboundMessage, ImOutboundMessage };

const QR_BASE = 'https://ilinkai.weixin.qq.com/';
const BOT_TYPE = '3';
const TEXT_LIMIT = 1800;
const POLL_TIMEOUT_MS = 35_000;
const SEND_TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 10_000;
const TYPING_TIMEOUT_MS = 10_000;
const TYPING_TICKET_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_EXPIRED = -14;
const REPLY_NEEDS_INBOUND = -2;
const CONTEXT_TOKEN_LIMIT = 50;
const START_RETRY_DELAYS_MS = [250, 1_000, 3_000];
const ILINK_APP_ID = 'bot';
const ILINK_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6;
const ILINK_PROTOCOL_VERSION = '2.4.6';
const CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c';
const CDN_HOST = 'novac2c.cdn.weixin.qq.com';
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 15_000;

type IlinkObject = Record<string, unknown>;

type WireMessage = IlinkObject;

interface Failure extends Error {
  permanent?: boolean;
  expired?: boolean;
  timeout?: boolean;
  retryAfter?: number;
}

const fail = (reason: string, opts: Omit<Failure, keyof Error> = {}): Failure =>
  Object.assign(new Error(reason), opts);

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const withSlash = (value: string) => `${value.replace(/(?<!\/)\/+$/, '')}/`;
const qrBase = () => withSlash(process.env.CAIRN_WECHAT_QR_BASE?.trim() || QR_BASE);

const clientHeaders = () => ({
  'iLink-App-Id': ILINK_APP_ID,
  'iLink-App-ClientVersion': String(ILINK_CLIENT_VERSION),
});

const randomUin = () =>
  Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64');

const objectAt = (value: IlinkObject, key: string): IlinkObject | undefined => {
  const inner = value[key];
  return inner !== null && typeof inner === 'object' && !Array.isArray(inner)
    ? (inner as IlinkObject)
    : undefined;
};

const HEX_KEY = /^[0-9a-fA-F]{32}$/;
const BASE64_KEY = /^[A-Za-z0-9+/_-]+={0,2}$/;
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF_MAGICS = ['GIF87a', 'GIF89a'];

interface ImageFormat {
  mimeType: string;
  ext: string;
}

const decodeBase64Key = (value: string): Buffer | undefined => {
  if (!BASE64_KEY.test(value)) return undefined;
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (normalized.length % 4 === 1) return undefined;
  const decoded = Buffer.from(
    `${normalized}${'='.repeat((4 - (normalized.length % 4)) % 4)}`,
    'base64',
  );
  return decoded.length > 0 ? decoded : undefined;
};

const imageKeyOf = (image: IlinkObject): Buffer | undefined => {
  const candidates = [objectAt(image, 'media')?.aes_key, image.aes_key, image.aeskey];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const raw = candidate.trim();
    if (HEX_KEY.test(raw)) return Buffer.from(raw, 'hex');
    const decoded = decodeBase64Key(raw);
    if (decoded === undefined) continue;
    if (decoded.length === 16) return decoded;
    if (decoded.length === 32 && HEX_KEY.test(decoded.toString('utf8'))) {
      return Buffer.from(decoded.toString('utf8'), 'hex');
    }
  }
  return undefined;
};

const imageUrlOf = (image: IlinkObject): string | undefined => {
  const media = objectAt(image, 'media');
  if (media === undefined) return undefined;
  const fullUrl = typeof media.full_url === 'string' ? media.full_url.trim() : '';
  if (fullUrl !== '') {
    try {
      const url = new URL(fullUrl);
      if (url.protocol === 'https:' && url.host === CDN_HOST) return url.toString();
    } catch (err) {
      console.warn('[im-wechat] ignoring invalid CDN image URL', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const query = typeof media.encrypt_query_param === 'string' ? media.encrypt_query_param : '';
  if (query === '') return undefined;
  return `${CDN_BASE}/download?encrypted_query_param=${encodeURIComponent(query)}`;
};

const imageFormatOf = (bytes: Buffer): ImageFormat | undefined => {
  if (bytes.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  if (GIF_MAGICS.includes(bytes.subarray(0, 6).toString('latin1'))) {
    return { mimeType: 'image/gif', ext: 'gif' };
  }
  if (
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  return undefined;
};

async function downloadImage(
  fetchFn: typeof fetch,
  url: string,
  signal: AbortSignal,
): Promise<Buffer | undefined> {
  const response = await fetchFn(url, { signal });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > IMAGE_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (response.body === null) return undefined;
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > IMAGE_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

const decryptImage = (ciphertext: Buffer, key: Buffer): Buffer | undefined => {
  try {
    const decipher = createDecipheriv('aes-128-ecb', key, null);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return undefined;
  }
};

async function inboundImage(
  image: IlinkObject,
  index: number,
  fetchFn: typeof fetch,
  stopping: AbortSignal,
): Promise<ImInboundFile> {
  const missing: ImInboundFile = {
    name: `wechat-image-${index}`,
    mimeType: null,
    dataBase64: null,
  };
  const url = imageUrlOf(image);
  const key = imageKeyOf(image);
  if (url === undefined || key === undefined) return missing;
  let cipher: Buffer | undefined;
  try {
    cipher = await downloadImage(
      fetchFn,
      url,
      AbortSignal.any([AbortSignal.timeout(IMAGE_TIMEOUT_MS), stopping]),
    );
  } catch {
    return missing;
  }
  if (cipher === undefined) return missing;
  const plain = decryptImage(cipher, key);
  if (plain === undefined) return missing;
  const format = imageFormatOf(plain);
  if (format === undefined) return missing;
  return {
    name: `wechat-image-${index}.${format.ext}`,
    mimeType: format.mimeType,
    dataBase64: plain.toString('base64'),
  };
}

const isUpdatesAnswer = (answer: IlinkObject) =>
  Array.isArray(answer.msgs) ||
  typeof answer.get_updates_buf === 'string' ||
  typeof answer.sync_buf === 'string';

const chunk = (text: string, limit: number) => chunkMarkdownCodeFenceSafe(text, limit);

function orderMessages(messages: unknown): WireMessage[] {
  if (!Array.isArray(messages)) return [];
  const list = messages.filter(
    (message): message is WireMessage => message !== null && typeof message === 'object',
  );
  if (list.length < 2) return list;
  const field = (['seq', 'create_time_ms'] as const).find((name) =>
    list.every((message) => {
      const value = message[name];
      return (
        (typeof value === 'number' && Number.isFinite(value)) ||
        (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
      );
    }),
  );
  if (field === undefined) return list;
  return list
    .map((message, index) => ({ message, index, order: Number(message[field]) }))
    .sort((left, right) => left.order - right.order || left.index - right.index)
    .map(({ message }) => message);
}

async function request(
  env: ImEnv,
  baseUrl: string,
  token: string,
  endpoint: string,
  body: IlinkObject,
  timeoutMs: number,
  options: { requireJson?: boolean; signal?: AbortSignal } = {},
): Promise<IlinkObject> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  timer.unref?.();
  const signal =
    options.signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, options.signal]);
  let response: Response;
  try {
    response = await env.fetch(`${baseUrl}ilink/bot/${endpoint}`, {
      method: 'POST',
      headers: {
        ...clientHeaders(),
        'content-type': 'application/json',
        'X-WECHAT-UIN': randomUin(),
        ...(token !== ''
          ? { authorization: `Bearer ${token}`, AuthorizationType: 'ilink_bot_token' }
          : {}),
      },
      body: JSON.stringify({ ...body, base_info: { channel_version: ILINK_PROTOCOL_VERSION } }),
      signal,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const timedOut =
      (error instanceof Error && error.name === 'AbortError') || /timeout|aborted/i.test(message);
    const cause = (error as { cause?: { code?: string; message?: string } } | undefined)?.cause;
    throw Object.assign(
      new Error(timedOut ? 'timeout' : String(cause?.code ?? cause?.message ?? message), {
        cause: error,
      }),
      { timeout: timedOut },
    ) as Failure;
  } finally {
    clearTimeout(timer);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if (signal.aborted) {
      throw Object.assign(new Error('timeout', { cause: error }), { timeout: true }) as Failure;
    }
    text = '';
  }
  let parsed: unknown;
  try {
    parsed = text === '' ? {} : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const json =
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as IlinkObject)
      : undefined;
  if (response.status === 429 || json?.ret === 429) {
    throw fail('WeChat rate limited the request', {
      retryAfter: Number(response.headers.get('retry-after')),
    });
  }
  if (response.status === 401 || response.status === 403) {
    throw fail('WeChat refused the token', { permanent: true, expired: true });
  }
  if (!response.ok) throw fail(`WeChat answered ${response.status}`);
  if (json === undefined) {
    if (options.requireJson === true) throw fail('WeChat answered an unreadable response');
    return {};
  }
  return json;
}

function toWechatSendError(error: unknown): ImSendError {
  if (error instanceof ImSendError) return error;
  const failure = error as Failure;
  const message = reasonOf(error);
  if (failure.expired === true) {
    return new ImSendError('permanent', message, { authExpired: true });
  }
  if (failure.permanent === true) {
    return new ImSendError('permanent', message);
  }
  if (failure.retryAfter !== undefined && Number.isFinite(failure.retryAfter)) {
    return new ImSendError('retry', message, { retryAfterMs: failure.retryAfter * 1000 });
  }
  return asSendError(error);
}

function isStaleContextToken(answer: IlinkObject): boolean {
  const code = Number(answer.ret ?? answer.errcode);
  if (code !== REPLY_NEEDS_INBOUND) return false;
  const detail = typeof answer.errmsg === 'string' ? answer.errmsg.trim().toLowerCase() : '';
  return detail === 'prepare failed' || detail === 'unknown error';
}

function wechatSendFailure(answer: IlinkObject): ImSendError {
  const code = Number(answer.ret ?? answer.errcode);
  const detail =
    typeof answer.errmsg === 'string' && answer.errmsg.trim() !== ''
      ? answer.errmsg.trim()
      : String(code);
  if (code === SESSION_EXPIRED || code === 401 || code === 403) {
    return new ImSendError('permanent', `WeChat refused the reply (${detail})`, {
      authExpired: true,
    });
  }
  if (code === REPLY_NEEDS_INBOUND) {
    return new ImSendError('permanent', `WeChat could not prepare the reply (${detail})`, {
      reason: 'wechat-needs-inbound',
    });
  }
  return new ImSendError('permanent', `WeChat refused the reply (${detail})`, {
    reason: 'platform-refused',
  });
}

function parseContextTokens(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (raw === undefined || raw === '') return map;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return map;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
  for (const [key, value] of Object.entries(parsed)) {
    if (key !== '' && typeof value === 'string' && value !== '') {
      map.delete(key);
      map.set(key, value);
      if (map.size > CONTEXT_TOKEN_LIMIT) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
    }
  }
  return map;
}

export function createWechatAdapter(): ImAdapter {
  const logins = new Map<string, { qrcode: string; expiresAt: number }>();
  return {
    platform: 'wechat',

    async check(fields) {
      const token = fields.token?.trim() ?? '';
      if (token === '') return { ok: false, reason: 'missing iLink bot token' };
      const baseUrl = fields.baseUrl?.trim() ?? '';
      if (baseUrl !== '') {
        try {
          const url = new URL(baseUrl);
          if (url.protocol !== 'https:' && url.protocol !== 'http:') {
            return { ok: false, reason: 'baseUrl must be an http(s) URL' };
          }
        } catch {
          return { ok: false, reason: 'baseUrl is not a URL' };
        }
      }
      const botId = fields.ilinkBotId?.trim() ?? '';
      const userId = fields.ilinkUserId?.trim() ?? '';
      const label = botId !== '' ? botId : userId;
      return { ok: true, accountLabel: label === '' ? 'WeChat' : `WeChat ${label}` };
    },

    async loginStart(env) {
      const response = await env.fetch(`${qrBase()}ilink/bot/get_bot_qrcode?bot_type=${BOT_TYPE}`, {
        method: 'POST',
        headers: { ...clientHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({ local_token_list: [] }),
      });
      const body = (await response.json().catch(() => ({}))) as IlinkObject;
      if (body.qrcode === undefined) {
        throw new Error(String(body.errmsg ?? 'WeChat did not return a code'));
      }
      const expiresAt = env.now() + 5 * 60_000;
      const loginId = `wx_${randomBytes(8).toString('hex')}`;
      logins.set(loginId, { qrcode: String(body.qrcode), expiresAt });
      for (const [id, held] of logins) if (held.expiresAt < env.now()) logins.delete(id);
      return { loginId, qr: String(body.qrcode_img_content ?? body.qrcode), expiresAt };
    },

    async loginWait(loginId, env) {
      const held = logins.get(String(loginId));
      if (held === undefined) return { status: 'expired' };
      if (held.expiresAt < env.now()) {
        logins.delete(String(loginId));
        return { status: 'expired' };
      }
      const base = qrBase();
      const response = await env
        .fetch(`${base}ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(held.qrcode)}`, {
          headers: clientHeaders(),
          signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
        })
        .catch(() => undefined);
      const body = ((await response?.json().catch(() => ({}))) ?? {}) as IlinkObject;
      const status = String(body.status ?? 'wait');
      if (status === 'expired' || status === 'invalid') {
        logins.delete(String(loginId));
        return { status: 'expired' };
      }
      if (status !== 'confirmed') return { status: 'pending' };
      logins.delete(String(loginId));
      return {
        status: 'done',
        fields: {
          token: String(body.bot_token ?? ''),
          ilinkBotId: String(body.ilink_bot_id ?? ''),
          ilinkUserId: String(body.ilink_user_id ?? ''),
          baseUrl: String(body.baseurl ?? base),
        },
      };
    },

    async connect(fields, handlers, env) {
      const token = fields.token ?? '';
      const baseUrl = withSlash(
        fields.baseUrl !== undefined && fields.baseUrl !== '' ? fields.baseUrl : QR_BASE,
      );
      const contextTokens = parseContextTokens(fields.contextTokensJson);
      const typingTickets = new Map<string, { ticket: string; expiresAt: number }>();
      let cursor = typeof fields.pollOffset === 'string' ? fields.pollOffset : '';
      let stopped = false;
      let readyOnce = false;
      const stopping = new AbortController();

      const call = (endpoint: string, body: IlinkObject, timeoutMs: number, requireJson = false) =>
        request(env, baseUrl, token, endpoint, body, timeoutMs, {
          requireJson,
          signal: stopping.signal,
        });

      const degraded = (reason: string) =>
        handlers.onStatus(readyOnce ? 'degraded' : 'connecting', reason);

      const deliver = async (message: WireMessage): Promise<void> => {
        const userId = String(message.from_user_id ?? '');
        if (userId === '') return;
        const contextToken = String(message.context_token ?? '');
        if (contextToken !== '' && contextTokens.get(userId) !== contextToken) {
          contextTokens.delete(userId);
          contextTokens.set(userId, contextToken);
          while (contextTokens.size > CONTEXT_TOKEN_LIMIT) {
            const oldest = contextTokens.keys().next().value;
            if (oldest === undefined) break;
            contextTokens.delete(oldest);
          }
          handlers.onSecretField?.(
            'contextTokensJson',
            JSON.stringify(Object.fromEntries(contextTokens)),
          );
        }
        const texts: string[] = [];
        const images: ImInboundFile[] = [];
        const imageItems: { image: IlinkObject; index: number }[] = [];
        for (const raw of Array.isArray(message.item_list) ? message.item_list : []) {
          const item =
            raw !== null && typeof raw === 'object' ? (raw as IlinkObject) : ({} as IlinkObject);
          const type = Number(item.type);
          if (type === 1 && objectAt(item, 'text_item')?.text !== undefined) {
            texts.push(String(objectAt(item, 'text_item')?.text));
          } else if (type === 3 && objectAt(item, 'voice_item')?.text !== undefined) {
            texts.push(String(objectAt(item, 'voice_item')?.text));
          } else if (type === 2) {
            const image = objectAt(item, 'image_item');
            if (image !== undefined) imageItems.push({ image, index: imageItems.length + 1 });
          }
        }
        images.push(
          ...(await Promise.all(
            imageItems.map(({ image, index }) =>
              inboundImage(image, index, env.fetch, stopping.signal),
            ),
          )),
        );
        if (stopped) return;
        handlers.onMessage({
          chat: { key: userId, kind: 'direct', title: null },
          sender: { id: userId, name: null },
          text: texts.join('\n').trim(),
          images,
          files: [],
          messageId: String(message.client_id ?? message.message_id ?? ''),
          mentioned: false,
        });
      };

      const notifyStart = async () => {
        const answer = await call('msg/notifystart', {}, START_TIMEOUT_MS);
        const code = answer.errcode ?? answer.ret;
        if (code === undefined || Number(code) === 0) return;
        if (Number(code) === SESSION_EXPIRED) {
          throw fail('WeChat session expired; scan the QR code again', {
            permanent: true,
            expired: true,
          });
        }
        throw fail(`WeChat did not start the session (${String(code)})`, { permanent: true });
      };

      const poll = async () => {
        while (!stopped) {
          let answer: IlinkObject;
          try {
            answer = await call(
              'getupdates',
              { get_updates_buf: cursor },
              POLL_TIMEOUT_MS + 15_000,
              true,
            );
          } catch (error) {
            if (stopped) return;
            const failure = error as Failure;
            if (failure.timeout === true) continue;
            if (failure.expired === true) {
              handlers.onStatus('expired', reasonOf(error));
              return;
            }
            if (failure.permanent === true) {
              handlers.onStatus('error', reasonOf(error));
              return;
            }
            degraded(reasonOf(error));
            await sleepAbortable(env.sleep, 3_000, stopping.signal);
            continue;
          }
          if (stopped) return;
          const code = answer.ret ?? answer.errcode;
          if (Number(code) === SESSION_EXPIRED || Number(code) === 401 || Number(code) === 403) {
            handlers.onStatus(
              'expired',
              Number(code) === SESSION_EXPIRED
                ? 'WeChat session expired; scan the QR code again'
                : `WeChat answered ${String(code)}`,
            );
            return;
          }
          if (code !== undefined && Number(code) !== 0) {
            degraded(`WeChat answered ${String(code)}`);
            await sleepAbortable(env.sleep, 3_000, stopping.signal);
            continue;
          }
          if (answer.ret === undefined && !isUpdatesAnswer(answer)) {
            degraded('WeChat answered an unreadable response');
            await sleepAbortable(env.sleep, 3_000, stopping.signal);
            continue;
          }
          readyOnce = true;
          handlers.onStatus('ready');
          for (const message of orderMessages(answer.msgs)) {
            if (stopped) return;
            try {
              await deliver(message);
            } catch (err) {
              console.warn('[im-wechat] failed to deliver inbound WeChat message', {
                err: err instanceof Error ? err.message : String(err),
              });
            }
          }
          if (
            typeof answer.get_updates_buf === 'string' &&
            answer.get_updates_buf !== '' &&
            answer.get_updates_buf !== cursor
          ) {
            cursor = answer.get_updates_buf;
            handlers.onOffset?.(cursor);
          }
        }
      };

      const run = async () => {
        try {
          let shown = false;
          for (let attempt = 0; !stopped; attempt += 1) {
            try {
              await notifyStart();
              break;
            } catch (error) {
              if (stopped) return;
              const failure = error as Failure;
              if (failure.permanent === true) {
                handlers.onStatus(failure.expired === true ? 'expired' : 'error', reasonOf(error));
                return;
              }
              const wait = START_RETRY_DELAYS_MS[attempt];
              if (wait === undefined) {
                if (!shown) {
                  shown = true;
                  degraded(reasonOf(error));
                }
                await sleepAbortable(env.sleep, 3_000, stopping.signal);
              } else {
                await sleepAbortable(env.sleep, wait, stopping.signal);
              }
            }
          }
          if (!stopped) await poll();
        } catch (error) {
          if (!stopped) handlers.onStatus('error', reasonOf(error));
        }
      };

      handlers.onStatus('connecting');
      const worker = run();

      const typingTicket = async (chatKey: string): Promise<string> => {
        const cached = typingTickets.get(chatKey);
        if (cached !== undefined && cached.expiresAt > env.now()) return cached.ticket;
        const contextToken = contextTokens.get(chatKey) ?? '';
        const answer = await call(
          'getconfig',
          {
            ilink_user_id: chatKey,
            ...(contextToken !== '' ? { context_token: contextToken } : {}),
          },
          TYPING_TIMEOUT_MS,
        );
        const code = answer.ret ?? answer.errcode;
        if (code !== undefined && Number(code) !== 0) {
          throw fail(`WeChat did not return a typing ticket (${String(code)})`);
        }
        const ticket = typeof answer.typing_ticket === 'string' ? answer.typing_ticket : '';
        if (ticket === '') throw fail('WeChat did not return a typing ticket');
        typingTickets.set(chatKey, { ticket, expiresAt: env.now() + TYPING_TICKET_TTL_MS });
        while (typingTickets.size > CONTEXT_TOKEN_LIMIT) {
          const oldest = typingTickets.keys().next().value;
          if (oldest === undefined) break;
          typingTickets.delete(oldest);
        }
        return ticket;
      };

      const sendTyping = async (chatKey: string, ticket: string, status: 1 | 2) => {
        const answer = await call(
          'sendtyping',
          { ilink_user_id: chatKey, typing_ticket: ticket, status },
          TYPING_TIMEOUT_MS,
        );
        const code = answer.ret ?? answer.errcode;
        if (code !== undefined && Number(code) !== 0) {
          typingTickets.delete(chatKey);
          throw fail(`WeChat refused the typing state (${String(code)})`);
        }
      };

      return {
        offset: () => (cursor === '' ? null : cursor),
        typing: async (chatKey: string, state: 'start' | 'stop' = 'start') => {
          if (stopped) return;
          if (state === 'stop') {
            const held = typingTickets.get(chatKey);
            if (held === undefined) return;
            if (held.expiresAt <= env.now()) {
              typingTickets.delete(chatKey);
              return;
            }
            await sendTyping(chatKey, held.ticket, 2);
            return;
          }
          const cached = typingTickets.get(chatKey);
          const ticket = await typingTicket(chatKey);
          try {
            await sendTyping(chatKey, ticket, 1);
          } catch (error) {
            if (
              cached === undefined ||
              cached.ticket !== ticket ||
              typingTickets.get(chatKey) !== undefined
            ) {
              throw error;
            }
            await sendTyping(chatKey, await typingTicket(chatKey), 1);
          }
        },
        send: async (rawMsg: ImOutboundMessage) => {
          if (stopped) {
            throw new ImSendError('permanent', 'WeChat connection is stopped');
          }
          const msg: ImOutboundMessage = { ...rawMsg, text: redactPostText(rawMsg.text) };
          const sendOnce = (text: string, contextToken: string | undefined) =>
            call(
              'sendmessage',
              {
                msg: {
                  from_user_id: '',
                  to_user_id: msg.chatKey,
                  client_id: `cairn-${randomBytes(8).toString('hex')}`,
                  message_type: 2,
                  message_state: 2,
                  item_list: [{ type: 1, text_item: { text } }],
                  ...(contextToken !== undefined && contextToken !== ''
                    ? { context_token: contextToken }
                    : {}),
                },
              },
              SEND_TIMEOUT_MS,
            );
          const dropContextToken = () => {
            contextTokens.delete(msg.chatKey);
            handlers.onSecretField?.(
              'contextTokensJson',
              JSON.stringify(Object.fromEntries(contextTokens)),
            );
          };
          for (const text of chunk(msg.text, TEXT_LIMIT)) {
            let contextToken = contextTokens.get(msg.chatKey);
            let answer: IlinkObject;
            try {
              answer = await sendOnce(text, contextToken);
            } catch (error) {
              throw toWechatSendError(error);
            }
            if (isStaleContextToken(answer) && contextToken !== undefined && contextToken !== '') {
              dropContextToken();
              contextToken = undefined;
              try {
                answer = await sendOnce(text, undefined);
              } catch (error) {
                throw toWechatSendError(error);
              }
            }
            const sendCode = answer.ret ?? answer.errcode;
            if (sendCode !== undefined && Number(sendCode) !== 0) {
              throw wechatSendFailure(answer);
            }
          }
        },
        stop: async () => {
          if (stopped) return;
          stopped = true;
          stopping.abort(new Error('stopped'));
          await worker.catch(() => undefined);
        },
      };
    },
  };
}
