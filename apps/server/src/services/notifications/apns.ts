import { sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { connect as connectHttp2 } from 'node:http2';
import type { PushMessage } from './push-types.js';

export type ApnsEnvironment = 'production' | 'sandbox';

export interface ApnsConfig {
  keyId: string;
  teamId: string;
  bundleId: string;
  privateKeyPem: string;
}

export interface ApnsRequest {
  authority: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export interface ApnsResponse {
  status: number;
  body: string;
}

export type ApnsTransport = (req: ApnsRequest) => Promise<ApnsResponse>;

const APNS_TOKEN_RE = /^[a-f0-9]{64,256}$/;
const APNS_ENDPOINT_RE = /^apns:\/\/(production|sandbox)\/([a-f0-9]{64,256})$/;
const EXPIRED_REASONS: readonly string[] = [
  'BadDeviceToken',
  'Unregistered',
  'DeviceTokenNotForTopic',
];
const APNS_TIMEOUT_MS = 10_000;

export function formatApnsEndpoint(
  deviceToken: string,
  environment: ApnsEnvironment = 'production',
): string {
  const normalized = deviceToken.trim().toLowerCase();
  if (!APNS_TOKEN_RE.test(normalized)) {
    throw new Error('invalid APNs device token');
  }
  return `apns://${environment}/${normalized}`;
}

export function parseApnsEndpoint(
  endpoint: string,
): { environment: ApnsEnvironment; deviceToken: string } | null {
  const match = APNS_ENDPOINT_RE.exec(endpoint.trim().toLowerCase());
  if (!match) return null;
  const env = match[1] === 'sandbox' ? 'sandbox' : 'production';
  return { environment: env, deviceToken: match[2] ?? '' };
}

export function loadApnsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ApnsConfig | null {
  const keyId = env.CAIRN_APNS_KEY_ID?.trim() ?? '';
  const teamId = env.CAIRN_APNS_TEAM_ID?.trim() ?? '';
  const bundleId = env.CAIRN_APNS_BUNDLE_ID?.trim() ?? '';
  if (!keyId || !teamId || !bundleId) return null;

  let privateKeyPem = env.CAIRN_APNS_PRIVATE_KEY?.trim() ?? '';
  if (privateKeyPem.includes('\\n')) {
    privateKeyPem = privateKeyPem.replaceAll('\\n', '\n');
  }
  if (!privateKeyPem) {
    const keyPath = env.CAIRN_APNS_KEY_PATH?.trim() ?? '';
    if (!keyPath || !existsSync(keyPath)) return null;
    privateKeyPem = readFileSync(keyPath, 'utf8').trim();
  }
  if (!privateKeyPem) return null;
  return { keyId, teamId, bundleId, privateKeyPem };
}

export function createApnsJwt(config: ApnsConfig, nowSec = Math.floor(Date.now() / 1000)): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: config.keyId })).toString(
    'base64url',
  );
  const claims = Buffer.from(JSON.stringify({ iss: config.teamId, iat: nowSec })).toString(
    'base64url',
  );
  const signingInput = `${header}.${claims}`;
  const signature = sign('sha256', Buffer.from(signingInput), {
    key: config.privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return `${signingInput}.${signature}`;
}

export function buildApnsPayload(
  msg: PushMessage,
  delivery?: { id: string; teamId: string; required?: boolean },
): {
  aps: {
    alert: { title: string; body: string };
    sound: string;
    'content-available': number;
    'thread-id': string;
  };
  cairn: {
    href: string;
    tag: string;
    deliveryId?: string;
    teamId?: string;
  };
} {
  return {
    aps: {
      alert: {
        title: msg.title.slice(0, 200),
        body: msg.body,
      },
      sound: 'default',
      'content-available': 1,
      'thread-id': msg.tag,
    },
    cairn: {
      href: msg.href,
      tag: msg.tag,
      ...(delivery ? { deliveryId: delivery.id, teamId: delivery.teamId } : {}),
    },
  };
}

function defaultApnsHttp2Transport(req: ApnsRequest): Promise<ApnsResponse> {
  return new Promise<ApnsResponse>((resolve, reject) => {
    const client = connectHttp2(req.authority);
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      client.close();
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error('APNs request timed out')));
    }, req.timeoutMs);

    client.on('error', (err) => {
      clearTimeout(timer);
      finish(() => reject(err));
    });

    const stream = client.request({
      ':method': 'POST',
      ':path': req.path,
      ...req.headers,
    });
    let status = 0;
    const chunks: Buffer[] = [];
    stream.on('response', (headers) => {
      const rawStatus = headers[':status'];
      status =
        typeof rawStatus === 'number' ? rawStatus : Number.parseInt(String(rawStatus ?? 0), 10);
    });
    stream.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    stream.on('end', () => {
      clearTimeout(timer);
      finish(() => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
    });
    stream.on('error', (err) => {
      clearTimeout(timer);
      finish(() => reject(err));
    });
    stream.end(req.body);
  });
}

function parseApnsErrorReason(body: string): string | null {
  if (!body.trim()) return null;
  try {
    const parsed = JSON.parse(body) as { reason?: unknown };
    return typeof parsed.reason === 'string' ? parsed.reason : null;
  } catch {
    return null;
  }
}

export async function sendApnsNotification(opts: {
  config: ApnsConfig;
  environment: ApnsEnvironment;
  deviceToken: string;
  msg: PushMessage;
  delivery?: { id: string; teamId: string; required?: boolean };
  transport?: ApnsTransport;
  nowSec?: number;
}): Promise<'accepted' | 'expired' | 'failed'> {
  const authority =
    opts.environment === 'sandbox'
      ? 'https://api.sandbox.push.apple.com'
      : 'https://api.push.apple.com';
  const jwt = createApnsJwt(opts.config, opts.nowSec);
  const body = JSON.stringify(buildApnsPayload(opts.msg, opts.delivery));
  const transport = opts.transport ?? defaultApnsHttp2Transport;
  try {
    const res = await transport({
      authority,
      path: `/3/device/${opts.deviceToken}`,
      headers: {
        authorization: `bearer ${jwt}`,
        'apns-topic': opts.config.bundleId,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'content-type': 'application/json',
      },
      body,
      timeoutMs: APNS_TIMEOUT_MS,
    });
    if (res.status >= 200 && res.status < 300) return 'accepted';
    const reason = parseApnsErrorReason(res.body);
    if (res.status === 410 || (reason !== null && EXPIRED_REASONS.includes(reason))) {
      return 'expired';
    }
    return 'failed';
  } catch {
    return 'failed';
  }
}
