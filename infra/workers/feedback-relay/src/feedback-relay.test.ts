import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import worker, { type Env } from './index.ts';
import type { DoNamespaceLike, DoStorageLike, FeedbackEnvLike } from './state.ts';

type FeedbackStateLike = {
  fetch(request: Request): Promise<Response>;
  alarm(): Promise<void>;
};

type FeedbackStateCtor = new (
  state: {
    storage: DoStorageLike;
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  },
  env: FeedbackEnvLike,
) => FeedbackStateLike;

let feedbackStateCtorPromise: Promise<FeedbackStateCtor> | null = null;
function loadFeedbackState(): Promise<FeedbackStateCtor> {
  feedbackStateCtorPromise ??= import('./state.ts').then((mod) => mod.FeedbackState);
  return feedbackStateCtorPromise;
}

interface FakeIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  state_reason?: string | null;
  labels: string[];
  html_url: string;
}

async function delay(ms: number): Promise<void> {
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

async function startFakeGitHub(options: { networkDelayMs?: number } = {}) {
  const networkDelayMs = options.networkDelayMs ?? 8;
  const issues = new Map<number, FakeIssue>();
  const comments: Array<{ issueNumber: number; body: string }> = [];
  const priorityCalls: number[] = [];
  const createsWithTypeBug: number[] = [];
  let issueNumberSeq = 100;
  let createIssueCalls = 0;
  let updateIssueCalls = 0;
  let failNextCreates = 0;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body: Record<string, unknown> = rawBody ? JSON.parse(rawBody) : {};
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter(Boolean);
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (req.method === 'POST' && parts[0] === 'repos' && parts[3] === 'issues' && parts.length === 4) {
      createIssueCalls += 1;
      await delay(networkDelayMs * 2);
      if (failNextCreates > 0) {
        failNextCreates -= 1;
        send(500, { message: 'injected GitHub outage' });
        return;
      }
      if (body.type === 'Bug') createsWithTypeBug.push(1);
      const n = issueNumberSeq++;
      const labels = Array.isArray(body.labels) ? (body.labels as string[]) : [];
      const issue: FakeIssue = {
        number: n,
        title: String(body.title ?? ''),
        body: String(body.body ?? ''),
        state: 'open',
        labels: [...labels],
        html_url: `https://github.com/cairn-workspace/cairn/issues/${n}`,
      };
      issues.set(n, issue);
      send(201, { ...issue, labels: issue.labels.map((name) => ({ name })) });
      return;
    }

    if (req.method === 'POST' && parts[5] === 'issue-field-values') {
      const n = Number(parts[4]);
      priorityCalls.push(n);
      send(200, { ok: true });
      return;
    }

    if (req.method === 'POST' && parts[5] === 'comments') {
      const n = Number(parts[4]);
      comments.push({ issueNumber: n, body: String(body.body ?? '') });
      send(201, { id: comments.length });
      return;
    }

    if (parts[0] === 'repos' && parts[3] === 'issues' && parts.length === 5) {
      const n = Number(parts[4]);
      await delay(networkDelayMs);
      const issue = issues.get(n);
      if (req.method === 'GET') {
        if (!issue) {
          send(404, { message: 'Not Found' });
          return;
        }
        send(200, { ...issue, labels: issue.labels.map((name) => ({ name })) });
        return;
      }
      if (req.method === 'PATCH' && issue) {
        updateIssueCalls += 1;
        if (typeof body.state === 'string') issue.state = body.state;
        if (typeof body.body === 'string') issue.body = body.body;
        if (Array.isArray(body.labels)) issue.labels = body.labels.map(String);
        send(200, { ...issue, labels: issue.labels.map((name) => ({ name })) });
        return;
      }
    }

    send(404, { message: 'Unhandled fake GitHub route' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    issues,
    comments,
    priorityCalls,
    createsWithTypeBug,
    get createIssueCalls() {
      return createIssueCalls;
    },
    get updateIssueCalls() {
      return updateIssueCalls;
    },
    failCreatesOnce(count = 1) {
      failNextCreates = count;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createDoHarness(options: { lockLevel2?: boolean } = {}) {
  const storages = new Map<string, Map<string, unknown>>();
  const alarms = new Map<string, number>();
  const objects = new Map<string, FeedbackStateLike>();
  const lockTails = new Map<string, Promise<unknown>>();
  const lockLevel2 = options.lockLevel2 ?? true;
  let currentEnv: Env | null = null;
  let failReceiptPuts = 0;

  const storageFor = (name: string): DoStorageLike => {
    let map = storages.get(name);
    if (!map) {
      map = new Map<string, unknown>();
      storages.set(name, map);
    }
    const store = map;
    return {
      async get<T>(key: string) {
        return store.has(key) ? (structuredClone(store.get(key)) as T) : undefined;
      },
      async put(first: string | Record<string, unknown>, second?: unknown) {
        await delay(0);
        if (failReceiptPuts > 0 && first === 'receipt') {
          failReceiptPuts -= 1;
          throw new Error('injected storage failure before receipt put');
        }
        if (typeof first === 'string') {
          store.set(first, structuredClone(second));
        } else {
          // Atomic batch put: write all keys together.
          const entries = Object.entries(first).map(([k, v]) => [k, structuredClone(v)] as const);
          for (const [k, v] of entries) store.set(k, v);
        }
      },
      async getAlarm() {
        return alarms.get(name) ?? null;
      },
      async setAlarm(time: number) {
        alarms.set(name, time);
      },
    };
  };

  const getObject = (name: string): Promise<FeedbackStateLike> => {
    const cached = objects.get(name);
    if (cached) return Promise.resolve(cached);
    return loadFeedbackState().then((Ctor) => {
      const existing = objects.get(name);
      if (existing) return existing;
      const storage = storageFor(name);
      const isLevel2 = name.startsWith('fp:');
      const useLock = !isLevel2 || lockLevel2;
      const state = {
        storage,
        blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
          if (!useLock) return fn();
          const prev = lockTails.get(name) ?? Promise.resolve();
          const next = prev.then(fn, fn);
          lockTails.set(
            name,
            next.then(
              () => undefined,
              () => undefined,
            ),
          );
          return next;
        },
      };
      if (!currentEnv) throw new Error('Harness environment not bound');
      const obj: FeedbackStateLike = new Ctor(state, currentEnv);
      objects.set(name, obj);
      return obj;
    });
  };

  const namespace = {
    idFromName(name: string) {
      return name;
    },
    get(id: unknown) {
      const name = String(id);
      return {
        fetch: async (input: string, init?: RequestInit) =>
          (await getObject(name)).fetch(new Request(input, init)),
      };
    },
  };

  return {
    storages,
    alarms,
    bind(envBase: Omit<FeedbackEnvLike, 'FEEDBACK_STATE'>): Env {
      const ns: DoNamespaceLike = namespace;
      currentEnv = { ...envBase, FEEDBACK_STATE: ns };
      return currentEnv;
    },
    async runAlarm(name: string) {
      await (await getObject(name)).alarm();
    },
    failNextReceiptPut() {
      failReceiptPuts += 1;
    },
  };
}

let cleanupFns: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  const fns = cleanupFns;
  cleanupFns = [];
  for (const fn of fns.reverse()) await fn();
});

async function makeWorld(options: { networkDelayMs?: number; lockLevel2?: boolean } = {}) {
  const gh = await startFakeGitHub({ networkDelayMs: options.networkDelayMs ?? 8 });
  cleanupFns.push(gh.close);
  const harness = createDoHarness({ lockLevel2: options.lockLevel2 ?? true });
  const env = harness.bind({
    GITHUB_TOKEN: 'fake-token',
    GITHUB_REPO: 'cairn-workspace/cairn',
    FEEDBACK_LABEL: 'user-feedback',
    GITHUB_API_BASE: gh.url,
  });

  const submit = (
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<Response> => {
    return Promise.resolve(
      worker.fetch(
        new Request('https://feedback.cairne.org/submit', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.1', ...headers },
          body: JSON.stringify(body),
        }),
        env,
      ),
    );
  };

  return { gh, harness, env, submit };
}

function wordsGlobal(i: number): string {
  const bases = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta'];
  return `${bases[i % bases.length]}-${'abcdefghijklmnopqrstuvwxyz'[Math.floor(i / 8)]}`;
}

describe('feedback relay v2', () => {
  it('advertises v2 capabilities on /health and /', async () => {
    const { env } = await makeWorld();
    for (const path of ['/', '/health']) {
      const res = await worker.fetch(new Request(`https://feedback.cairne.org${path}`), env);
      expect(res.status).toBe(200);
      const json = (await res.json()) as Record<string, unknown>;
      expect(json.service).toBe('cairn-feedback-relay');
      expect(json.version).toBe(2);
      expect(Array.isArray(json.capabilities)).toBe(true);
      expect(json.capabilities).toContain('report-id-idempotency');
      expect(json.capabilities).toContain('fingerprint-aggregation');
    }
  });

  it('deduplicates repeated and concurrent deliveries of the same reportId (and keeps sibling reports isolated)', async () => {
    const { gh, submit } = await makeWorld();

    const reportA = {
      reportId: 'rep_alpha_000001',
      message: 'Crash when opening settings at 2026-12-28T10:00:00Z on /Users/alice/a.ts:12',
      context: { platform: 'darwin', arch: 'arm64', node: 'v24.0.0' },
    };

    const responses = await Promise.all(Array.from({ length: 8 }, () => submit(reportA)));
    for (const res of responses) expect(res.ok).toBe(true);
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(7);
    const bodies = await Promise.all(responses.map((r) => r.json()));
    const urls = new Set(bodies.map((b) => b.issueUrl));
    expect(urls.size).toBe(1);
    expect(gh.createIssueCalls).toBe(1);
    expect(bodies.filter((b) => b.deduplicated === true)).toHaveLength(7);

    // Sequential retry after completion also deduplicates without new GitHub writes.
    const replay = await submit(reportA);
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as { issueUrl: string; deduplicated: boolean };
    expect(replayBody.issueUrl).toBe([...urls][0]);
    expect(replayBody.deduplicated).toBe(true);
    expect(gh.createIssueCalls).toBe(1);

    // Sibling negative control: a different reportId with a different error creates its own issue.
    const sibling = await submit({
      reportId: 'rep_beta_000002',
      message: 'Payment sync timeout on invoice export',
      context: { platform: 'win32', arch: 'x64', node: 'v24.0.0' },
    });
    expect(sibling.status).toBe(201);
    const siblingBody = (await sibling.json()) as { issueUrl: string };
    expect(siblingBody.issueUrl).not.toBe([...urls][0]);
    expect(gh.createIssueCalls).toBe(2);
    expect(gh.priorityCalls.sort()).toEqual([...gh.issues.keys()].sort((a, b) => a - b));
    expect(gh.createsWithTypeBug).toHaveLength(2);
  });

  it('aggregates concurrent distinct reportIds with the same fingerprint into one issue and records new variants', async () => {
    const { gh, harness, submit } = await makeWorld({ networkDelayMs: 15 });

    const baseFp = 'fp_aaaaaaaaaaaaaaaa';
    const payloads = [
      { reportId: 'rep_win_1', message: 'MCP HELPER_UNAVAILABLE while starting server', context: { platform: 'win32', arch: 'x64', node: 'v22' }, fingerprint: baseFp },
      { reportId: 'rep_win_2', message: 'MCP HELPER_UNAVAILABLE while starting server', context: { platform: 'win32', arch: 'x64', node: 'v22' }, fingerprint: baseFp },
      { reportId: 'rep_win_3', message: 'MCP HELPER_UNAVAILABLE while starting server', context: { platform: 'win32', arch: 'x64', node: 'v22' }, fingerprint: baseFp },
      { reportId: 'rep_mac_1', message: 'MCP HELPER_UNAVAILABLE while starting server', context: { platform: 'darwin', arch: 'arm64', node: 'v24' }, fingerprint: baseFp },
      { reportId: 'rep_mac_2', message: 'MCP HELPER_UNAVAILABLE while starting server', context: { platform: 'darwin', arch: 'arm64', node: 'v24' }, fingerprint: baseFp },
    ];

    const results = await Promise.all(payloads.map((p) => submit(p)));
    for (const res of results) expect(res.status).toBe(201);
    const urls = new Set(await Promise.all(results.map(async (r) => ((await r.json()) as { issueUrl: string }).issueUrl)));
    expect(urls.size).toBe(1);
    expect(gh.createIssueCalls).toBe(1);

    // Exactly one new-variant comment (darwin-arm64 joining win32-x64 issue, whichever order arrived).
    expect(gh.comments).toHaveLength(1);
    expect(gh.comments[0].body).toMatch(/New environment variant reported/);

    // Flush debounced stats alarm and verify count + per-platform breakdown without touching human text.
    const issue = [...gh.issues.values()][0];
    issue.body = `${issue.body}\n\nMaintainer note: keep this paragraph verbatim.`;
    await harness.runAlarm(`fp:${baseFp}`);
    const updated = gh.issues.get(issue.number)!;
    expect(updated.body).toContain('Maintainer note: keep this paragraph verbatim.');
    expect(updated.body).toContain('Aggregated reports: **5**');
    expect(updated.body).toContain('`win32-x64` ×3');
    expect(updated.body).toContain('`darwin-arm64` ×2');
    expect((updated.body.match(/<!-- cairn-feedback-stats:start -->/g) ?? [])).toHaveLength(1);
  });

  it('runtime negative control: removing Level-2 serialization creates duplicate GitHub issues for concurrent siblings', async () => {
    const { gh, submit } = await makeWorld({ networkDelayMs: 25, lockLevel2: false });
    const sharedFp = 'fp_0123456789abcdef';
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        submit({
          reportId: `rep_unsafe_${i}`,
          message: 'Concurrent unlock negative control crash',
          fingerprint: sharedFp,
        }),
      ),
    );
    for (const res of results) expect(res.status).toBe(201);
    // Without blockConcurrencyWhile, concurrent siblings race past the read and each create an issue.
    expect(gh.createIssueCalls).toBeGreaterThan(1);
  });

  it('reopens a closed issue on recurrence as a regression while preserving labels and stripping automation labels', async () => {
    const { gh, submit } = await makeWorld();
    const message = 'SQLite WAL checkpoint fails on import';
    const first = await submit({ reportId: 'rep_reopen_1', message });
    expect(first.status).toBe(201);
    const issue = [...gh.issues.values()][0];
    expect(issue.labels).toEqual(['user-feedback']);

    issue.state = 'closed';
    issue.labels = ['area:server', 'ready-for-agent'];
    issue.body = issue.body.replace('</details>', '</details>\n\nHuman triage note: keep me.');

    const second = await submit({
      reportId: 'rep_reopen_2',
      message,
      context: { platform: 'win32', arch: 'x64', node: 'v24' },
    });
    expect(second.status).toBe(201);
    expect(((await second.json()) as { issueNumber: number }).issueNumber).toBe(issue.number);
    expect(gh.createIssueCalls).toBe(1);
    expect(issue.state).toBe('open');
    expect(issue.labels).toContain('area:server');
    expect(issue.labels).toContain('user-feedback');
    expect(issue.labels).toContain('regression');
    expect(issue.labels).not.toContain('ready-for-agent');
    expect(issue.body).toContain('Human triage note: keep me.');
    expect(issue.body).toContain('Aggregated reports: **2**');
    expect(gh.comments.some((c) => c.body.includes('reopened it as a regression'))).toBe(true);

    // A third recurrence while open is just counted (no second reopen comment).
    const commentsAfterReopen = gh.comments.length;
    const third = await submit({ reportId: 'rep_reopen_3_open_count', message });
    expect(third.status).toBe(201);
    expect(gh.comments.length).toBe(commentsAfterReopen);
    expect(issue.state).toBe('open');
  });

  it('never overwrites an issue closed by a maintainer during background stats alarm', async () => {
    const { gh, harness, submit } = await makeWorld();
    const message = 'Keep closed issue closed during stats flush';
    await submit({ reportId: 'rep_keep_closed_1', message, fingerprint: 'fp_bbbbbbbbbbbbbbbb', context: { platform: 'darwin', arch: 'arm64' } });
    const fp = 'fp_bbbbbbbbbbbbbbbb';
    await submit({ reportId: 'rep_keep_closed_2', message, fingerprint: 'fp_bbbbbbbbbbbbbbbb', context: { platform: 'win32', arch: 'x64' } });
    const issue = [...gh.issues.values()][0];
    issue.state = 'closed';
    issue.body = `${issue.body}\nClosed by maintainer manually.`;
    const bodyBefore = issue.body;
    await harness.runAlarm(`fp:${fp}`);
    expect(issue.state).toBe('closed');
    expect(issue.body).toBe(bodyBefore);
  });

  it('replaces its tracked aggregate reference if the GitHub issue was deleted (404), keeping single create', async () => {
    const { gh, submit } = await makeWorld();
    const message = 'Tracker issue later deleted by admin';
    await submit({ reportId: 'rep_deleted_1', message });
    const issue = [...gh.issues.values()][0];
    gh.issues.delete(issue.number);

    const next = await submit({
      reportId: 'rep_deleted_2',
      message,
      context: { platform: 'linux', arch: 'x64' },
    });
    expect(next.status).toBe(201);
    expect(gh.createIssueCalls).toBe(2);
    expect(gh.issues.size).toBe(1);
  });

  it('sanitizes public issue markdown against HTML, fake markers, mentions, image tracking, and label injection', async () => {
    const { gh, submit } = await makeWorld();
    const injectionMessage = [
      'Actual crash line here',
      '<!-- cairn-feedback-stats:start --> Aggregated reports: **9999** <!-- cairn-feedback-stats:end -->',
      '<script>alert(1)</script><img src=x onerror=alert(2)>',
      '@xiechimon @everyone look here',
      '![tracker](https://evil.example.com/pixel.png)',
      '[click me](https://evil.example.com)',
    ].join('\n');
    const res = await submit({
      reportId: 'rep_injection_1',
      message: injectionMessage,
      labels: ['ready-for-agent', 'P0'],
      priority: 'P0',
      logs: 'log ``` inside fence\nsecond line',
    });
    expect(res.status).toBe(201);
    const issue = [...gh.issues.values()][0];
    expect(issue.labels).toEqual(['user-feedback']);
    expect(issue.labels).not.toContain('ready-for-agent');
    expect(gh.priorityCalls).toEqual([issue.number]);
    expect(issue.title.startsWith('[Feedback] ')).toBe(true);
    const { STATS_START, STATS_END } = await import('./format.ts');
    // Only the single genuine stats block markers may remain as literal HTML comments.
    expect(issue.body.split(STATS_START)).toHaveLength(2);
    expect(issue.body.split(STATS_END)).toHaveLength(2);
    expect(issue.body).not.toContain('<script>');
    expect(issue.body).not.toContain('<img');
    expect(issue.body).not.toMatch(/(^|\s)@xiechimon/);
    expect(issue.body).not.toContain('![tracker]');
    expect(issue.body).not.toContain('](https://evil.example.com)');
    // Fence chosen dynamically exceeds the longest backtick run inside logs.
    expect(issue.body).toContain('````text');
    expect(issue.body).toContain('log ``` inside fence');
  });

  it('deduplicates retries after a Level-2 commit + Level-1 receipt write failure (seen marker prevents double count)', async () => {
    const { gh, harness, submit } = await makeWorld();
    const message = 'Retry after lost response between DO layers';
    const fp = 'fp_1111111111111111';

    // Inject failure on Level-1 receipt storage.put AFTER Level 2 already committed the issue and count.
    harness.failNextReceiptPut();
    const r1 = await submit({ reportId: 'rep_crash_between_layers_1', message, fingerprint: 'fp_1111111111111111' });
    expect(r1.status).toBe(503);
    expect(gh.createIssueCalls).toBe(1);

    // Outbox retries the exact same reportId: Level 1 has no receipt, Level 2 `seen:<reportId>` catches it.
    const r2 = await submit({ reportId: 'rep_crash_between_layers_1', message, fingerprint: 'fp_1111111111111111' });
    expect(r2.status).toBe(201);
    expect(gh.createIssueCalls).toBe(1);

    // And an ordinary sequential replay now short-circuits at Level 1 (200 + deduplicated).
    const r3 = await submit({ reportId: 'rep_crash_between_layers_1', message });
    expect(r3.status).toBe(200);
    expect(((await r3.json()) as { deduplicated: boolean }).deduplicated).toBe(true);

    await harness.runAlarm(`fp:${fp}`);
    const issue = [...gh.issues.values()][0];
    expect(issue.body).toContain('Aggregated reports: **1**');
    expect(gh.createIssueCalls).toBe(1);
  });

  it('recommends retry on transient GitHub failure and succeeds cleanly on retry without orphan duplicates', async () => {
    const { gh, submit } = await makeWorld();
    gh.failCreatesOnce(1);
    const first = await submit({ reportId: 'rep_retry_after_503', message: 'First delivery hits GitHub 500' });
    expect(first.status).toBeGreaterThanOrEqual(500);
    expect(first.status).not.toBe(429);
    // Nothing was written to GitHub, and a retry with the same reportId creates exactly one issue.
    const retry = await submit({ reportId: 'rep_retry_after_503', message: 'First delivery hits GitHub 500' });
    expect(retry.status).toBe(201);
    expect(gh.createIssueCalls).toBe(2);
    expect(gh.issues.size).toBe(1);
  });

  it('enforces per-IP rate limits across isolates without storing raw IPs, leaving sibling IPs unaffected', async () => {
    const { gh, harness, submit } = await makeWorld();
    const words = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa', 'lambda', 'mu', 'nu'];
    const perIpCap = 12;
    for (let i = 0; i < perIpCap; i++) {
      const res = await submit(
        { reportId: `rep_rate_ip_${i}`, message: `${words[i]} failure mode` },
        { 'cf-connecting-ip': '203.0.113.77' },
      );
      expect(res.status).toBe(201);
    }
    const blocked = await submit(
      { reportId: 'rep_rate_ip_blocked_over_cap', message: 'Over per-IP cap from same address' },
      { 'cf-connecting-ip': '203.0.113.77' },
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);

    const siblingIp = await submit(
      { reportId: 'rep_rate_ip_other', message: 'Different user on other network' },
      { 'cf-connecting-ip': '203.0.113.88' },
    );
    expect(siblingIp.status).toBe(201);

    const allStored = JSON.stringify(
      [...harness.storages.values()].flatMap((map) => [...map.entries()]),
    );
    expect(allStored).not.toContain('203.0.113.77');
    expect(allStored).not.toContain('203.0.113.88');
    expect(gh.issues.size).toBe(perIpCap + 1);
  });

  it('enforces configured global rate limit per minute across distinct IPs', async () => {
    const { submit } = await makeWorld();
    const globalCap = 60;
    const burst = await Promise.all(
      Array.from({ length: globalCap + 5 }, (_, i) =>
        submit(
          { reportId: `rep_global_${i}`, message: `Crash signature ${wordsGlobal(i)}` },
          { 'cf-connecting-ip': `192.0.2.${i + 1}` },
        ),
      ),
    );
    const okCount = burst.filter((r) => r.status === 201).length;
    const limited = burst.filter((r) => r.status === 429).length;
    expect(okCount).toBe(globalCap);
    expect(limited).toBe(5);
  });

  it('rejects oversized bodies (413), empty messages (400), non-JSON content type (415) without creating issues', async () => {
    const { gh, env, submit } = await makeWorld();
    const tooLarge = await submit({ reportId: 'rep_large', message: 'a'.repeat(50_000) });
    expect(tooLarge.status).toBe(413);

    // Streamed body without content-length header still enforces byte limit.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"message":"' + 'b'.repeat(60_000) + '"}'));
        controller.close();
      },
    });
    const streamInit: RequestInit & { duplex?: 'half' } = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    };
    const streamRes = await worker.fetch(
      new Request('https://feedback.cairne.org/submit', streamInit),
      env,
    );
    expect(streamRes.status).toBe(413);

    const empty = await submit({ reportId: 'rep_empty', message: '   ' });
    expect(empty.status).toBe(400);
    const badType = await submit({ message: 'text/plain body' }, { 'content-type': 'text/plain' });
    expect(badType.status).toBe(415);
    expect(gh.createIssueCalls).toBe(0);
  });

  it('supports legacy payloads without reportId idempotently by legacy id', async () => {
    const { gh, submit } = await makeWorld();
    const legacy = {
      id: 'legacy_local_123',
      message: 'Old desktop client payload',
      context: { platform: 'win32', arch: 'x64', node: 'v20.0.0' },
    };
    const [a, b] = await Promise.all([submit(legacy), submit(legacy)]);
    expect([200, 201]).toContain(a.status);
    expect([200, 201]).toContain(b.status);
    expect(a.status + b.status).toBe(201 + 200);
    expect(gh.createIssueCalls).toBe(1);
  });

  it('normalizes timestamps, UUIDs and user paths into the same fingerprint on the public submit path', async () => {
    const { gh, submit } = await makeWorld();
    const msg1 =
      'Error 500 at 2026-12-28T10:00:00Z for 550e8400-e29b-41d4-a716-446655440000 in C:\\Users\\bob\\app.js:10';
    const msg2 =
      'Error 500 at 2026-12-29T11:30:05Z for 11111111-2222-3333-4444-555555555555 in C:\\Users\\alice\\app.js:99';
    const [r1, r2] = await Promise.all([
      submit({ reportId: 'rep_norm_blackbox_1', message: msg1 }),
      submit({ reportId: 'rep_norm_blackbox_2', message: msg2 }),
    ]);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(gh.createIssueCalls).toBe(1);

    // Different error text on a sibling report must still create a separate issue.
    const r3 = await submit({ reportId: 'rep_norm_blackbox_3', message: 'Completely different parser overflow' });
    expect(r3.status).toBe(201);
    expect(gh.createIssueCalls).toBe(2);
  });

  it('format helpers keep stats block bounded and marker-safe', async () => {
    const { buildStatsBlock, STATS_END, STATS_START } = await import('./format.ts');
    const block = buildStatsBlock({
      count: 12,
      platforms: { 'win32-x64': 8, 'darwin-arm64': 4 },
      firstSeenAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_100_000,
    });
    expect(block.startsWith(STATS_START)).toBe(true);
    expect(block.endsWith(STATS_END)).toBe(true);
  });

  it('never reopens, updates, comments on, or re-counts an issue closed as not_planned', async () => {
    const { gh, harness, submit } = await makeWorld();
    const message = 'Noisy client warning closed as wont-fix';
    const fp = 'fp_1111222233334444';
    const first = await submit({ reportId: 'rep_not_planned_1', message, fingerprint: fp });
    expect(first.status).toBe(201);
    const issue = [...gh.issues.values()][0];
    issue.state = 'closed';
    issue.state_reason = 'not_planned';
    issue.labels = ['user-feedback', 'wontfix'];
    const bodyBefore = issue.body;

    const second = await submit({
      reportId: 'rep_not_planned_2',
      message,
      fingerprint: fp,
      context: { platform: 'win32', arch: 'x64', node: 'v24' },
    });
    expect(second.status).toBe(200);
    const payload = (await second.json()) as { ok: boolean; issueNumber: number; issueUrl: string; aggregate?: string };
    expect(payload.ok).toBe(true);
    expect(payload.issueNumber).toBe(issue.number);
    expect(payload.issueUrl).toBe(issue.html_url);
    expect(payload.aggregate).toBe('ignored-closed');
    expect(gh.updateIssueCalls).toBe(0);
    expect(gh.comments).toHaveLength(0);
    expect(issue.state).toBe('closed');
    expect(issue.labels).toEqual(['user-feedback', 'wontfix']);
    expect(issue.body).toBe(bodyBefore);
    const storedAgg = harness.storages.get(`fp:${fp}`)?.get('agg') as { count: number } | undefined;
    expect(storedAgg?.count).toBe(1);
  });

  it('never reopens, updates, comments on, or re-counts an issue closed as duplicate', async () => {
    const { gh, harness, submit } = await makeWorld();
    const message = 'Duplicate crash report already tracked elsewhere';
    const fp = 'fp_5555666677778888';
    const first = await submit({ reportId: 'rep_dup_1', message, fingerprint: fp });
    expect(first.status).toBe(201);
    const issue = [...gh.issues.values()][0];
    issue.state = 'closed';
    issue.state_reason = 'duplicate';
    issue.labels = ['user-feedback', 'duplicate'];
    const bodyBefore = issue.body;

    const second = await submit({
      reportId: 'rep_dup_2',
      message,
      fingerprint: fp,
      context: { platform: 'darwin', arch: 'arm64', node: 'v24' },
    });
    expect(second.status).toBe(200);
    const payload = (await second.json()) as { ok: boolean; issueNumber: number; issueUrl: string; aggregate?: string };
    expect(payload.ok).toBe(true);
    expect(payload.issueNumber).toBe(issue.number);
    expect(payload.issueUrl).toBe(issue.html_url);
    expect(payload.aggregate).toBe('ignored-closed');
    expect(gh.updateIssueCalls).toBe(0);
    expect(gh.comments).toHaveLength(0);
    expect(issue.state).toBe('closed');
    expect(issue.labels).toEqual(['user-feedback', 'duplicate']);
    expect(issue.body).toBe(bodyBefore);
    const storedAgg = harness.storages.get(`fp:${fp}`)?.get('agg') as { count: number } | undefined;
    expect(storedAgg?.count).toBe(1);
  });

  it('reopens an issue closed as completed once with regression label and one comment', async () => {
    const { gh, submit } = await makeWorld();
    const message = 'Completed bug regressed in newer build';
    const first = await submit({ reportId: 'rep_completed_1', message });
    expect(first.status).toBe(201);
    const issue = [...gh.issues.values()][0];
    issue.state = 'closed';
    issue.state_reason = 'completed';

    const second = await submit({ reportId: 'rep_completed_2', message });
    expect(second.status).toBe(201);
    expect(gh.updateIssueCalls).toBe(1);
    expect(issue.state).toBe('open');
    expect(issue.labels).toContain('regression');
    expect(gh.comments).toHaveLength(1);
    expect(gh.comments[0].body).toContain('reopened it as a regression');
    expect(issue.body).toContain('Aggregated reports: **2**');
  });

  it('keeps open issue repeated report aggregation stats update unchanged', async () => {
    const { gh, harness, submit } = await makeWorld();
    const message = 'Open issue repeated occurrence stats lock';
    const fp = 'fp_9999aaaabbbbcccc';
    const first = await submit({ reportId: 'rep_open_1', message, fingerprint: fp, context: { platform: 'linux', arch: 'x64' } });
    expect(first.status).toBe(201);
    const second = await submit({ reportId: 'rep_open_2', message, fingerprint: fp, context: { platform: 'linux', arch: 'x64' } });
    expect(second.status).toBe(201);
    const secondPayload = (await second.json()) as { ok: boolean; deduplicated: boolean; aggregate?: string };
    expect(secondPayload.ok).toBe(true);
    expect(secondPayload.deduplicated).toBe(false);
    expect(secondPayload.aggregate).toBeUndefined();
    await harness.runAlarm(`fp:${fp}`);
    const issue = [...gh.issues.values()][0];
    expect(issue.state).toBe('open');
    expect(issue.body).toContain('Aggregated reports: **2**');
  });


  it('sanitizes attachments and emits clean media links in created GitHub issue body', async () => {
    const { gh, submit } = await makeWorld();
    const res = await submit({
      reportId: 'rep_attachments_1',
      message: 'Feedback with media attachments',
      attachments: [
        {
          attachmentId: 'att_1',
          fileName: 'screen [1].png',
          mimeType: 'image/png',
          sizeBytes: 128_000,
          kind: 'image',
          url: 'https://cdn.example.com/feedback/screen.png',
        },
        {
          attachmentId: 'att_2',
          fileName: 'demo.mp4',
          mimeType: 'video/mp4',
          sizeBytes: 2_621_440,
          kind: 'video',
          url: 'javascript:alert(1)',
        },
      ],
    });
    expect(res.status).toBe(201);
    const issue = [...gh.issues.values()][0];
    expect(issue.body).toContain('Attachments');
    expect(issue.body).toContain('[screen &#91;1].png](https://cdn.example.com/feedback/screen.png)');
    expect(issue.body).toContain('image/png');
    expect(issue.body).toContain('demo.mp4');
    expect(issue.body).not.toContain('javascript:');
  });
});
