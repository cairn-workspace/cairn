import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createGitHubAppTokenProvider, resetGitHubAppAuthCacheForTests, signGitHubAppJwt } from './app-auth.ts';
import { GitHubClient } from './github.ts';
import worker, { type Env } from './index.ts';

function makeKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    pkcs1Pem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    pkcs8Pem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function verifyJwt(jwt: string, publicKeyPem: string): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const [h, p, s] = jwt.split('.');
  const b64 = (x: string) => Buffer.from(x, 'base64url');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKeyPem, b64(s!));
  expect(ok).toBe(true);
  return {
    header: JSON.parse(b64(h!).toString('utf8')) as Record<string, unknown>,
    payload: JSON.parse(b64(p!).toString('utf8')) as Record<string, unknown>,
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  resetGitHubAppAuthCacheForTests();
  for (const fn of cleanups.reverse()) await fn();
  cleanups.length = 0;
});

async function startMockGitHubAppApi(expiresInSeconds = 3600) {
  const calls: Array<{ method: string; path: string; auth: string; body: Record<string, unknown> }> = [];
  let mintCount = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const auth = String(req.headers.authorization ?? '');
    calls.push({ method: req.method ?? '', path: u.pathname, auth, body });
    const send = (code: number, data: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (req.method === 'GET' && u.pathname === '/repos/cairn-workspace/cairn/installation') {
      send(200, { id: 4242 });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/app/installations/4242/access_tokens') {
      mintCount += 1;
      send(201, {
        token: `ghs_installation_${mintCount}`,
        expires_at: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
      });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/repos/cairn-workspace/cairn/issues') {
      if (!auth.startsWith('Bearer ghs_')) {
        send(401, { message: 'bad credentials - not an installation token' });
        return;
      }
      send(201, {
        number: 900 + mintCount,
        html_url: 'https://github.com/cairn-workspace/cairn/issues/900',
        state: 'open',
        body: body.body ?? null,
        labels: Array.isArray(body.labels) ? body.labels : [],
      });
      return;
    }
    if (u.pathname.includes('issue-field-values')) {
      send(200, { ok: true });
      return;
    }
    send(404, { message: 'unhandled' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url, calls, get mintCount() { return mintCount; } };
}

describe('GitHub App bot identity for feedback relay', () => {
  it('signs verifiable RS256 JWTs from GitHub PKCS#1 PEM (including escaped single-line secret) and PKCS#8 PEM', async () => {
    const keys = makeKeyPair();
    const escapedPkcs1 = keys.pkcs1Pem.replace(/\n/g, '\\n');
    for (const pem of [keys.pkcs1Pem, escapedPkcs1, keys.pkcs8Pem]) {
      const jwt = await signGitHubAppJwt({ appId: '123456', privateKey: pem }, Date.UTC(2026, 11, 28, 12, 0, 0));
      const { header, payload } = verifyJwt(jwt, keys.publicKeyPem);
      expect(header.alg).toBe('RS256');
      expect(payload.iss).toBe('123456');
      expect(payload.exp).toBe(payload.iat! + 600);
    }
  });

  it('mints least-privilege installation tokens, caches and coalesces concurrent calls, and refreshes near expiry', async () => {
    const keys = makeKeyPair();
    const gh = await startMockGitHubAppApi(4 * 60);
    const provider = createGitHubAppTokenProvider({
      appId: '123456',
      privateKey: keys.pkcs1Pem,
      apiBase: gh.url,
      repo: 'cairn-workspace/cairn',
    });

    const [t1, t2, t3] = await Promise.all([provider(), provider(), provider()]);
    expect(t1).toBe('ghs_installation_1');
    expect(t2).toBe(t1);
    expect(t3).toBe(t1);
    expect(gh.mintCount).toBe(1);

    const installLookup = gh.calls.find((c) => c.path.endsWith('/installation'))!;
    expect(verifyJwt(installLookup.auth.replace('Bearer ', ''), keys.publicKeyPem).payload.iss).toBe('123456');
    const mintCall = gh.calls.find((c) => c.path.endsWith('/access_tokens'))!;
    expect(mintCall.body).toEqual({ permissions: { issues: 'write' }, repositories: ['cairn'] });

    // Token expiry is only 4 minutes away (< 5-minute safety margin), so next call refreshes.
    const t4 = await provider();
    expect(t4).toBe('ghs_installation_2');
    expect(gh.mintCount).toBe(2);
  });

  it('uses explicit installationId without lookup and GitHubClient sends installation token on issue creation', async () => {
    const keys = makeKeyPair();
    const gh = await startMockGitHubAppApi(3600);
    const provider = createGitHubAppTokenProvider({
      appId: '999',
      privateKey: keys.pkcs8Pem,
      installationId: '4242',
      apiBase: gh.url,
      repo: 'cairn-workspace/cairn',
    });
    const client = new GitHubClient({ tokenProvider: provider, repo: 'cairn-workspace/cairn', apiBase: gh.url });
    await client.createIssue({ title: 'Feedback bot test A', body: 'body A', labels: ['user-feedback'] });
    await client.createIssue({ title: 'Feedback bot test B', body: 'body B', labels: ['user-feedback'] });

    expect(gh.calls.filter((c) => c.path.endsWith('/installation'))).toHaveLength(0);
    expect(gh.mintCount).toBe(1);
    const issuePosts = gh.calls.filter((c) => c.path === '/repos/cairn-workspace/cairn/issues');
    expect(issuePosts).toHaveLength(2);
    for (const post of issuePosts) expect(post.auth).toBe('Bearer ghs_installation_1');
  });

  it('end-to-end: Worker /submit creates issue with installation token and /health reports github-app author mode', async () => {
    const keys = makeKeyPair();
    const gh = await startMockGitHubAppApi(3600);

    const store = new Map<string, unknown>();
    const storage = {
      get: async <T,>(k: string) => structuredClone(store.get(k)) as T | undefined,
      put: async (a: string | Record<string, unknown>, b?: unknown) => {
        if (typeof a === 'string') store.set(a, structuredClone(b));
        else for (const [k, v] of Object.entries(a)) store.set(k, structuredClone(v));
      },
      getAlarm: async () => null,
      setAlarm: async () => undefined,
      list: async () => new Map(),
    };
    const { FeedbackState } = await import('./state.ts');
    let currentEnv: Env;
    const objects = new Map<string, { fetch(r: Request): Promise<Response>; alarm(): Promise<void> }>();
    const ns = {
      idFromName: (name: string) => name,
      get: (id: unknown) => {
        const name = String(id);
        return {
          fetch: async (input: string, init?: RequestInit) => {
            if (!objects.has(name)) {
              objects.set(name, new FeedbackState({ storage, blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn() } as never, currentEnv));
            }
            return objects.get(name)!.fetch(new Request(input, init));
          },
        };
      },
    };
    currentEnv = {
      GITHUB_TOKEN: 'personal-pat-should-not-be-used',
      GITHUB_APP_ID: '123456',
      GITHUB_APP_PRIVATE_KEY: keys.pkcs1Pem,
      GITHUB_REPO: 'cairn-workspace/cairn',
      GITHUB_API_BASE: gh.url,
      FEEDBACK_STATE: ns as unknown as Env['FEEDBACK_STATE'],
    };

    const health = await worker.fetch(new Request('https://feedback.cairne.org/health'), currentEnv);
    expect(health.status).toBe(200);
    expect(((await health.json()) as { issueAuthor?: string }).issueAuthor).toBe('github-app');

    const submit = await worker.fetch(
      new Request('https://feedback.cairne.org/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
        body: JSON.stringify({
          reportId: 'bot-e2e-0001',
          message: 'Windows feedback helper should file via GitHub App bot identity',
          variantKey: 'bot-e2e-variant',
          appVersion: '0.1.0',
          os: 'windows',
          arch: 'x64',
          locale: 'zh-CN',
        }),
      }),
      currentEnv,
    );
    expect(submit.status).toBe(201);
    const body = (await submit.json()) as { issueUrl: string; deduplicated?: boolean };
    expect(body.issueUrl).toContain('/issues/');
    expect(body.deduplicated).toBe(false);
    const issuePost = gh.calls.find((c) => c.path === '/repos/cairn-workspace/cairn/issues')!;
    expect(issuePost.auth).toBe('Bearer ghs_installation_1');
  });
});
