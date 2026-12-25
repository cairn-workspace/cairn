export type RelayRole = 'host' | 'client';

export type DurableObjectLocationHint =
  | 'wnam'
  | 'enam'
  | 'sam'
  | 'weur'
  | 'eeur'
  | 'apac'
  | 'oc'
  | 'afr'
  | 'me';

export interface RelayTokenPayload {
  roomId: string;
  role: RelayRole;
  exp: number;
}

const VALID_LOCATION_HINTS: ReadonlySet<string> = new Set([
  'wnam',
  'enam',
  'sam',
  'weur',
  'eeur',
  'apac',
  'oc',
  'afr',
  'me',
]);

const CONTINENT_TO_HINT: Readonly<Record<string, DurableObjectLocationHint>> = {
  NA: 'wnam',
  SA: 'sam',
  EU: 'weur',
  AS: 'apac',
  OC: 'oc',
  AF: 'afr',
};

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function fromBase64Url(input: string): Uint8Array | null {
  try {
    const pad = '='.repeat((4 - (input.length % 4)) % 4);
    const binary = atob(input.replaceAll('-', '+').replaceAll('_', '/') + pad);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return new Uint8Array(sig);
}

export async function signRelayToken(payload: RelayTokenPayload, secret: string): Promise<string> {
  const body = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = toBase64Url(await hmacSha256(secret, body));
  return `${body}.${sig}`;
}

export async function verifyRelayToken(
  token: string | null | undefined,
  secret: string,
  roomId: string,
  role: RelayRole,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (!token) return false;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return false;
  const body = token.slice(0, dot);
  const sig = fromBase64Url(token.slice(dot + 1));
  if (sig === null) return false;
  const expected = await hmacSha256(secret, body);
  if (!timingSafeEqual(sig, expected)) return false;
  const decoded = fromBase64Url(body);
  if (decoded === null) return false;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(decoded)) as Partial<RelayTokenPayload>;
    if (typeof parsed.exp !== 'number' || parsed.exp <= nowMs) return false;
    if (parsed.role !== role) return false;
    return parsed.roomId === '*' || parsed.roomId === roomId;
  } catch {
    return false;
  }
}

export function resolveLocationHint(
  request: Request,
  env: { LOCATION_HINT?: string },
): DurableObjectLocationHint | undefined {
  const configured = env.LOCATION_HINT?.trim().toLowerCase() ?? 'auto';
  if (configured === '' || configured === 'off' || configured === 'none') {
    return undefined;
  }
  if (VALID_LOCATION_HINTS.has(configured)) {
    return configured as DurableObjectLocationHint;
  }
  const headerHint = request.headers.get('X-Cairn-Region')?.trim().toLowerCase();
  if (headerHint && VALID_LOCATION_HINTS.has(headerHint)) {
    return headerHint as DurableObjectLocationHint;
  }
  const cf = (request as Request & { cf?: { continent?: string } }).cf;
  const continent = cf?.continent?.toUpperCase();
  if (continent && continent in CONTINENT_TO_HINT) {
    return CONTINENT_TO_HINT[continent];
  }
  return undefined;
}

export function readBearerToken(request: Request): string | null {
  const auth = request.headers.get('Authorization');
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() ?? null;
}
