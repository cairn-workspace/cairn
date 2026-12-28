export interface GitHubAppAuthOptions {
  appId: string;
  privateKey: string;
  installationId?: string | undefined;
  apiBase: string;
  repo: string;
}

interface CachedToken {
  token: string;
  expiresAtMs: number;
  installationId: string;
}

const tokenCache = new Map<string, CachedToken>();
const inflight = new Map<string, Promise<CachedToken>>();
let importedKeys = new Map<string, Promise<CryptoKey>>();

export function resetGitHubAppAuthCacheForTests(): void {
  tokenCache.clear();
  inflight.clear();
  importedKeys = new Map();
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function derLengthBytes(length: number): number[] {
  if (length < 0x80) return [length];
  const out: number[] = [];
  let n = length;
  while (n > 0) {
    out.unshift(n & 0xff);
    n >>>= 8;
  }
  return [0x80 | out.length, ...out];
}

function derTlv(tag: number, content: number[]): number[] {
  return [tag, ...derLengthBytes(content.length), ...content];
}

function pkcs1DerToPkcs8Der(pkcs1: Uint8Array): Uint8Array {
  // SEQUENCE { INTEGER 0, SEQUENCE { OID 1.2.840.113549.1.1.1, NULL }, OCTET STRING pkcs1 }
  const version = [0x02, 0x01, 0x00];
  const algId = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = derTlv(0x04, [...pkcs1]);
  const seq = derTlv(0x30, [...version, ...algId, ...octet]);
  return new Uint8Array(seq);
}

function normalizePem(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('\\n') && !trimmed.includes('\n')) {
    return trimmed.replace(/\\n/g, '\n');
  }
  return trimmed;
}

function decodeBase64(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function importSigningKey(pemInput: string): Promise<CryptoKey> {
  const cacheKey = pemInput.length > 64 ? `${pemInput.slice(0, 48)}:${pemInput.length}:${pemInput.slice(-32)}` : pemInput;
  const existing = importedKeys.get(cacheKey);
  if (existing) return existing;
  const task = (async () => {
    const pem = normalizePem(pemInput);
    let der: Uint8Array;
    if (pem.includes('BEGIN RSA PRIVATE KEY')) {
      const body = pem.replace('-----BEGIN RSA PRIVATE KEY-----', '').replace('-----END RSA PRIVATE KEY-----', '');
      der = pkcs1DerToPkcs8Der(decodeBase64(body));
    } else if (pem.includes('BEGIN PRIVATE KEY')) {
      const body = pem.replace('-----BEGIN PRIVATE KEY-----', '').replace('-----END PRIVATE KEY-----', '');
      der = decodeBase64(body);
    } else {
      der = decodeBase64(pem);
    }
    const buf = new ArrayBuffer(der.byteLength);
    new Uint8Array(buf).set(der);
    return crypto.subtle.importKey('pkcs8', buf, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  })();
  importedKeys.set(cacheKey, task);
  return task;
}

export async function signGitHubAppJwt(opts: Pick<GitHubAppAuthOptions, 'appId' | 'privateKey'>, nowMs = Date.now()): Promise<string> {
  const nowSec = Math.floor(nowMs / 1000);
  const header = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const payload = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: opts.appId })),
  );
  const signingInput = `${header}.${payload}`;
  const key = await importSigningKey(opts.privateKey);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;
}

async function mintAppToken(opts: GitHubAppAuthOptions, nowMs: number): Promise<CachedToken> {
  const base = opts.apiBase.replace(/\/+$/, '');
  const jwt = await signGitHubAppJwt(opts, nowMs);
  const headers = {
    authorization: `Bearer ${jwt}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'cairn-feedback-relay',
    'content-type': 'application/json',
  };

  let installationId = opts.installationId?.trim() ?? '';
  if (!installationId) {
    const res = await fetch(`${base}/repos/${opts.repo}/installation`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`GitHub App installation lookup failed (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { id?: unknown };
    if (typeof data.id !== 'number' || data.id <= 0) {
      throw new Error('GitHub App installation lookup returned invalid id');
    }
    installationId = String(data.id);
  }

  const repoName = opts.repo.split('/')[1] || opts.repo;
  const tokenRes = await fetch(`${base}/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ permissions: { issues: 'write' }, repositories: [repoName] }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!tokenRes.ok) {
    throw new Error(`GitHub App token mint failed (HTTP ${tokenRes.status})`);
  }
  const tokenData = (await tokenRes.json()) as { token?: unknown; expires_at?: unknown };
  if (typeof tokenData.token !== 'string' || tokenData.token.length === 0) {
    throw new Error('GitHub App token mint returned empty token');
  }
  const parsedExpiry = typeof tokenData.expires_at === 'string' ? Date.parse(tokenData.expires_at) : NaN;
  const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : nowMs + 50 * 60_000;
  return { token: tokenData.token, expiresAtMs, installationId };
}

export function createGitHubAppTokenProvider(opts: GitHubAppAuthOptions): () => Promise<string> {
  const cacheId = `${opts.appId}:${opts.installationId ?? 'auto'}:${opts.repo}:${opts.apiBase}`;
  return async () => {
    const now = Date.now();
    const cached = tokenCache.get(cacheId);
    if (cached && cached.expiresAtMs - now > 5 * 60_000) {
      return cached.token;
    }
    const pending = inflight.get(cacheId);
    if (pending) return (await pending).token;
    const promise = mintAppToken(opts, now);
    inflight.set(cacheId, promise);
    try {
      const fresh = await promise;
      tokenCache.set(cacheId, fresh);
      return fresh.token;
    } finally {
      inflight.delete(cacheId);
    }
  };
}
