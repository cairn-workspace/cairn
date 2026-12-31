import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { AccountUsageReadOptions, AvailableInstallation } from '@botiverse/oar';
import {
  accountDirFor,
  DOUBAO_OVERVIEW_URL,
  DOUBAO_QR_CHECK_URL,
  DOUBAO_QR_GET_URL,
  DOUBAO_SUMMARY_URL,
  readDoubaoAccountUsage,
  readDoubaoWebSession,
  writeDoubaoWebSession,
} from '@cairn/oar-runtime';
import {
  accountLoginModeSchema,
  accountLoginQrSchema,
  type MachineAccountLoginEventBody,
  startAccountLoginBodySchema,
} from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultRunnerAccountRuntime } from '../src/engine/oar/runner-accounts/types.js';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/engine/oar/runner-accounts.js';

const tempDirs: string[] = [];
const managers: RunnerAccountsManager[] = [];

interface MockNet {
  fetchImpl: typeof fetch;
  summaryCookies: string[];
  doubaoInstallationSpy: ReturnType<typeof vi.fn>;
  antigravityUsageSpy: ReturnType<typeof vi.fn>;
  checkBehavior?: () => 'new' | 'scanned' | 'confirmed' | 'expired' | 'refused';
}

function makeMockNet(pollScript?: readonly string[]): MockNet {
  const summaryCookies: string[] = [];
  let pollIdx = 0;
  let qrCounter = 0;
  const net: MockNet = {
    summaryCookies,
    doubaoInstallationSpy: vi.fn(async () => ({
      kind: 'available',
      via: 'executable',
      command: '/usr/local/bin/doubao',
    })),
    antigravityUsageSpy: vi.fn(async () => ({
      kind: 'available',
      rateLimited: false,
      windows: [
        {
          id: 'gemini-5h',
          label: 'Gemini 5h',
          usedRatio: 0.21,
          durationMs: 5 * 3_600_000,
          scope: { kind: 'models', name: 'Gemini Models' },
          resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      ],
    })),
    fetchImpl: async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(DOUBAO_QR_GET_URL)) {
        qrCounter += 1;
        const token = `qr-tok-${qrCounter}`;
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              token,
              qrcode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
              expire_time: Math.floor((Date.now() + 600_000) / 1000),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.startsWith(DOUBAO_QR_CHECK_URL)) {
        const token = new URL(url).searchParams.get('token') ?? 'tok-unknown';
        const status = net.checkBehavior
          ? net.checkBehavior()
          : (pollScript?.[Math.min(pollIdx, (pollScript?.length ?? 1) - 1)] ?? 'confirmed');
        pollIdx += 1;
        if (status !== 'confirmed') {
          return new Response(JSON.stringify({ code: 0, data: { status } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append('set-cookie', `sessionid=${token}; Path=/; HttpOnly`);
        headers.append('set-cookie', `sid_tt=sid-${token}; Path=/; HttpOnly`);
        return new Response(JSON.stringify({ code: 0, data: { status: 'confirmed' } }), {
          status: 200,
          headers,
        });
      }
      const headers = new Headers(init?.headers as NonNullable<RequestInit['headers']>);
      const cookie = headers.get('cookie') ?? '';
      if (url.startsWith(DOUBAO_SUMMARY_URL)) {
        summaryCookies.push(cookie);
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              window_limit_section: {
                window_limit_groups: [
                  {
                    group_key: 'win_5h',
                    title: '5小时额度',
                    used_percent: 12.5,
                    end_time: Math.floor((Date.now() + 3_600_000) / 1000),
                  },
                  {
                    group_key: 'win_week',
                    title: '每周额度',
                    used_percent: 30,
                    end_time: Math.floor((Date.now() + 5 * 86_400_000) / 1000),
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.startsWith(DOUBAO_OVERVIEW_URL)) {
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 404 });
    },
  };
  return net;
}

function makeDoubaoRuntime(net: MockNet): RunnerAccountRuntime {
  return {
    ...defaultRunnerAccountRuntime('doubao'),
    installation: (...args: Parameters<NonNullable<RunnerAccountRuntime['installation']>>) =>
      Reflect.apply(net.doubaoInstallationSpy, undefined, args),
    authStatus: async (_inst, options) => {
      const sessionFile = options?.env?.DOUBAO_WEB_SESSION_FILE;
      const tag =
        typeof sessionFile === 'string' && sessionFile !== ''
          ? basename(dirname(sessionFile))
          : 'doubao';
      return {
        kind: 'logged_in',
        source: 'test-doubao',
        account: { email: `${tag}@example.com` },
      };
    },
    listModels: async () => ({
      kind: 'ok',
      models: [{ id: 'doubao-seed', label: 'Doubao Seed' }],
    }),
    accountUsage: async (
      inst: AvailableInstallation,
      options?: AccountUsageReadOptions,
      deps?: { fetchImpl?: typeof fetch },
    ) => readDoubaoAccountUsage(inst, options, deps ?? { fetchImpl: net.fetchImpl }),
  };
}

function makeAntigravityRuntime(net: MockNet, home: string): RunnerAccountRuntime {
  const fakeAgy = join(home, 'fake-agy.sh');
  if (!existsSync(fakeAgy)) {
    writeFileSync(fakeAgy, '#!/bin/sh\nexit 0\n', { encoding: 'utf8', mode: 0o755 });
  }
  return {
    ...defaultRunnerAccountRuntime('antigravity'),
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command: fakeAgy,
      version: '1.0.0',
    }),
    authStatus: async () => ({
      kind: 'logged_in',
      source: 'test-agy',
      account: { email: 'agy@example.com' },
    }),
    listModels: async () => ({
      kind: 'ok',
      models: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro' }],
    }),
    accountUsage: (...args: Parameters<NonNullable<RunnerAccountRuntime['accountUsage']>>) =>
      Reflect.apply(net.antigravityUsageSpy, undefined, args),
  };
}

function makeManager(opts?: { pollScript?: readonly string[]; fetchImpl?: typeof fetch }) {
  const home = mkdtempSync(join(tmpdir(), 'cairn-doubao-web-q-'));
  tempDirs.push(home);
  const net = makeMockNet(opts?.pollScript);
  if (opts?.fetchImpl) net.fetchImpl = opts.fetchImpl;
  const manager = new RunnerAccountsManager({
    home,
    probeTimeoutMs: 3_000,
    doubaoWebPollIntervalMs: 1,
    doubaoUsageDeps: { fetchImpl: net.fetchImpl },
    runtimes: {
      doubao: makeDoubaoRuntime(net),
      antigravity: makeAntigravityRuntime(net, home),
    },
  });
  managers.push(manager);
  const sessionFileOf = (accountId: string) =>
    join(accountDirFor(home, 'doubao', accountId), 'web-session.json');
  return { home, net, manager, sessionFileOf };
}

afterEach(() => {
  for (const manager of managers.splice(0)) {
    const ref = Reflect.get(manager, 'eventQuotaRefresher') as { dispose?: () => void } | undefined;
    ref?.dispose?.();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Doubao web_quota protocol schema (#8090)', () => {
  it('accepts web_quota in shared login schemas and QR schema matches scan PNG', () => {
    expect(accountLoginModeSchema.safeParse('web_quota').success).toBe(true);
    expect(startAccountLoginBodySchema.safeParse({ mode: 'web_quota' }).success).toBe(true);
    expect(accountLoginQrSchema.safeParse('iVBORw0KGgoAAAANSUhEUg==').success).toBe(true);
  });
});

describe('RunnerAccountsManager Doubao web quota login and narrow refresh', () => {
  it('web_quota emits starting/scan/completed, persists session before completed, refreshes only target account and leaves sibling untouched', async () => {
    const { manager, net, sessionFileOf } = makeManager({
      pollScript: ['new', 'scanned', 'confirmed'],
    });
    const a1 = manager.ensureAccount('doubao', 'acct_d1', 'Primary Doubao');
    const a2 = manager.ensureAccount('doubao', 'acct_d2', 'Sibling Doubao');
    const siblingPath = sessionFileOf(a2.id);
    writeDoubaoWebSession(
      { cookie: 'sibling-cookie=keep-me-123; Path=/', updatedAt: new Date().toISOString() },
      siblingPath,
    );
    const siblingBefore = readFileSync(siblingPath, 'utf8');

    const events: MachineAccountLoginEventBody[] = [];
    const cookieReadyAtCompleted: boolean[] = [];
    const a1Path = sessionFileOf(a1.id);

    await manager.startLogin({
      loginId: 'lg-web-1',
      vendor: 'doubao',
      accountId: a1.id,
      mode: 'web_quota',
      onEvent: (ev) => {
        events.push(ev);
        if (ev.state === 'completed') {
          cookieReadyAtCompleted.push(
            existsSync(a1Path) && Boolean(readDoubaoWebSession(a1Path)?.cookie),
          );
        }
      },
    });

    expect(cookieReadyAtCompleted).toEqual([true]);
    expect(events.map((e) => e.state)).toContain('scan');
    const scanEv = events.find((e) => e.state === 'scan');
    expect(scanEv?.qr).toBe('iVBORw0KGgoAAAANSUhEUg==');
    const last = events.at(-1);
    expect(last?.state).toBe('completed');
    expect(last?.accountId).toBe(a1.id);

    const readSaved = readDoubaoWebSession(a1Path);
    expect(readSaved?.cookie).toContain('sessionid=qr-tok-');

    await vi.waitFor(
      () => {
        const entry = manager.cachedSnapshot().doubao?.accounts.find((a) => a.id === a1.id);
        expect(entry?.usage?.windows.length ?? 0).toBeGreaterThanOrEqual(2);
      },
      { timeout: 4_000, interval: 20 },
    );

    const targetEntry = manager.cachedSnapshot().doubao?.accounts.find((a) => a.id === a1.id);
    const w5h = targetEntry?.usage?.windows.find((w) => w.id === 'win_5h');
    const wWeek = targetEntry?.usage?.windows.find((w) => w.id === 'win_week');
    expect(w5h?.durationMs).toBe(5 * 3_600_000);
    expect(w5h?.usedPercent).toBe(12.5);
    expect(wWeek?.durationMs).toBe(7 * 86_400_000);
    expect(wWeek?.usedPercent).toBe(30);

    expect(readFileSync(siblingPath, 'utf8')).toBe(siblingBefore);
    expect(net.summaryCookies.length).toBeGreaterThan(0);
    expect(net.summaryCookies.some((c) => c.includes('sessionid=qr-tok-'))).toBe(true);
    expect(net.summaryCookies.every((c) => !c.includes('sibling-cookie=keep-me-123'))).toBe(true);
    expect(net.doubaoInstallationSpy).not.toHaveBeenCalled();
  });

  it('cancel leaves pre-existing web session intact, creates no orphan account, and supports immediate retry', async () => {
    const { manager, net, sessionFileOf } = makeManager();
    net.checkBehavior = () => 'new';
    const existing = manager.ensureAccount('doubao', 'acct_keep', 'Keep');
    const keepPath = sessionFileOf(existing.id);
    writeDoubaoWebSession(
      { cookie: 'old-cookie=111', updatedAt: new Date().toISOString() },
      keepPath,
    );

    const countBefore = manager.listVendorAccounts('doubao').length;
    const events1: MachineAccountLoginEventBody[] = [];
    const p1 = manager.startLogin({
      loginId: 'lg-cancel-1',
      vendor: 'doubao',
      accountId: existing.id,
      mode: 'web_quota',
      onEvent: (ev) => {
        events1.push(ev);
      },
    });
    await vi.waitFor(() => expect(events1.some((e) => e.state === 'scan')).toBe(true));
    expect(manager.cancelLogin('lg-cancel-1')).toBe(true);
    await p1;

    expect(events1.at(-1)?.state).toBe('cancelled');
    expect(readDoubaoWebSession(keepPath)?.cookie).toBe('old-cookie=111');

    net.checkBehavior = () => 'new';
    const events2: MachineAccountLoginEventBody[] = [];
    const p2 = manager.startLogin({
      loginId: 'lg-cancel-fresh',
      vendor: 'doubao',
      mode: 'web_quota',
      onEvent: (ev) => {
        events2.push(ev);
      },
    });
    await vi.waitFor(() => expect(events2.some((e) => e.state === 'scan')).toBe(true));
    manager.cancelLogin('lg-cancel-fresh');
    await p2;
    expect(events2.at(-1)?.state).toBe('cancelled');
    expect(manager.listVendorAccounts('doubao').length).toBe(countBefore);

    net.checkBehavior = undefined;
    const events3: MachineAccountLoginEventBody[] = [];
    await manager.startLogin({
      loginId: 'lg-retry',
      vendor: 'doubao',
      accountId: existing.id,
      mode: 'web_quota',
      onEvent: (ev) => {
        events3.push(ev);
      },
    });
    expect(events3.at(-1)?.state).toBe('completed');
    expect(readDoubaoWebSession(keepPath)?.cookie).not.toBe('old-cookie=111');
    expect(readDoubaoWebSession(keepPath)?.cookie).toContain('sessionid=qr-tok-');
  });

  it('unscoped panel_open ensureFresh fans out to Antigravity and Doubao, sets quotaSync lastError=auth when cookie missing', async () => {
    const { manager, net, sessionFileOf } = makeManager();
    const d1 = manager.ensureAccount('doubao', 'acct_cookie', 'With cookie');
    const d2 = manager.ensureAccount('doubao', 'acct_nocookie', 'No cookie');
    const ant = manager.ensureAccount('antigravity', 'acct_agy', 'Antigravity');
    writeDoubaoWebSession(
      { cookie: 'sessionid=valid-d1-cookie', updatedAt: new Date().toISOString() },
      sessionFileOf(d1.id),
    );

    await manager.snapshot({ forceRefresh: false });
    net.doubaoInstallationSpy.mockClear();
    const antCallsBefore = net.antigravityUsageSpy.mock.calls.length;

    const res = manager.ensureFreshQuota({ trigger: 'panel_open' });
    expect(res.scheduled).toEqual(expect.arrayContaining([d1.id, d2.id, ant.id]));

    await vi.waitFor(
      () => {
        const snap = manager.cachedSnapshot();
        const e1 = snap.doubao?.accounts.find((a) => a.id === d1.id);
        const e2 = snap.doubao?.accounts.find((a) => a.id === d2.id);
        const eAnt = snap.antigravity?.accounts.find((a) => a.id === ant.id);
        expect(e1?.usage?.windows.length ?? 0).toBeGreaterThanOrEqual(2);
        expect(e2?.quotaSync?.refreshing).toBe(false);
        expect(e2?.quotaSync?.lastError).toBe('auth');
        expect(eAnt?.usage?.windows?.[0]?.usedPercent).toBe(21);
        expect(e1?.quotaSync).toBeDefined();
      },
      { timeout: 4_000, interval: 25 },
    );

    expect(net.antigravityUsageSpy.mock.calls.length).toBeGreaterThan(antCallsBefore);
    expect(net.doubaoInstallationSpy).not.toHaveBeenCalled();
  });

  it('web_quota on non-doubao vendor fails cleanly without invoking CLI login', async () => {
    const { manager } = makeManager();
    const ant = manager.ensureAccount('antigravity', 'acct_cli_only', 'Antigravity');
    const events: MachineAccountLoginEventBody[] = [];
    await manager.startLogin({
      loginId: 'lg-wrong-vendor',
      vendor: 'antigravity',
      accountId: ant.id,
      mode: 'web_quota',
      onEvent: (ev) => {
        events.push(ev);
      },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.state).toBe('failed');
  });

  it('deterministic seeded interleaving keeps sibling cookies isolated and session JSON always valid', async () => {
    let seed = 0x5eed1234;
    const randInt = (max: number) => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed % max;
    };

    const s1Id = 'acct_iso1';
    const s2Id = 'acct_iso2';
    const tokenTarget = new Map<string, string>([
      ['seed-s1', s1Id],
      ['seed-s2', s2Id],
    ]);
    const statusByToken = new Map<string, string>();
    let issuedCounter = 0;
    const QR_PREFIX = 'iVBORw0KGgo:';

    const customFetch: typeof fetch = async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(DOUBAO_QR_GET_URL)) {
        const token = `tok_${++issuedCounter}`;
        statusByToken.set(token, 'new');
        const pngB64 = Buffer.from(`${QR_PREFIX}${token}`, 'utf8').toString('base64');
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              token,
              qrcode: `data:image/png;base64,${pngB64}`,
              expire_time: Math.floor((Date.now() + 600_000) / 1000),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.startsWith(DOUBAO_QR_CHECK_URL)) {
        const token = new URL(url).searchParams.get('token') ?? '';
        const status = statusByToken.get(token) ?? 'new';
        if (status !== 'confirmed') {
          return new Response(JSON.stringify({ code: 0, data: { status } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append('set-cookie', `sessionid=${token}; Path=/; HttpOnly`);
        return new Response(JSON.stringify({ code: 0, data: { status: 'confirmed' } }), {
          status: 200,
          headers,
        });
      }
      if (url.startsWith(DOUBAO_SUMMARY_URL)) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              window_limit_section: {
                window_limit_groups: [{ group_key: 'w1', title: '5小时额度', used_percent: 10 }],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const home = mkdtempSync(join(tmpdir(), 'cairn-doubao-iso-'));
    tempDirs.push(home);
    const net: MockNet = {
      fetchImpl: customFetch,
      summaryCookies: [],
      doubaoInstallationSpy: vi.fn(async () => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: '/usr/local/bin/doubao',
      })),
      antigravityUsageSpy: vi.fn(),
    };
    const manager = new RunnerAccountsManager({
      home,
      probeTimeoutMs: 3_000,
      doubaoWebPollIntervalMs: 1,
      doubaoUsageDeps: { fetchImpl: customFetch },
      runtimes: { doubao: makeDoubaoRuntime(net) },
    });
    managers.push(manager);

    const pathFor = (id: string) => join(accountDirFor(home, 'doubao', id), 'web-session.json');
    manager.ensureAccount('doubao', s1Id, 'Iso1');
    manager.ensureAccount('doubao', s2Id, 'Iso2');
    writeDoubaoWebSession(
      { cookie: 'sessionid=seed-s1', updatedAt: new Date().toISOString() },
      pathFor(s1Id),
    );
    writeDoubaoWebSession(
      { cookie: 'sessionid=seed-s2', updatedAt: new Date().toISOString() },
      pathFor(s2Id),
    );

    const assertDiskInvariants = () => {
      for (const [id, seedTok] of [
        [s1Id, 'seed-s1'],
        [s2Id, 'seed-s2'],
      ] as const) {
        const session = readDoubaoWebSession(pathFor(id));
        expect(session, `session for ${id} must be valid JSON`).not.toBeNull();
        const match = session?.cookie.match(/sessionid=([^;]+)/);
        const tok = match?.[1];
        expect(tok, `session cookie token present for ${id}`).toBeTruthy();
        const owner = tok ? tokenTarget.get(tok) : undefined;
        expect(owner, `cookie token ${tok} (${owner}) must belong to ${id}`).toBe(id);
        expect(tok === seedTok || tok?.startsWith('tok_')).toBe(true);
      }
    };

    const inFlight: Array<{ loginId: string; promise: Promise<void> }> = [];
    for (let step = 0; step < 40; step += 1) {
      const action = randInt(6);
      if (action <= 1) {
        const accountId = randInt(2) === 0 ? s1Id : s2Id;
        const loginId = `lg-iso-${step}`;
        const outcome =
          (['confirmed', 'expired', 'refused', 'cancel'] as const)[randInt(4)] ?? 'cancel';
        const promise = manager.startLogin({
          loginId,
          vendor: 'doubao',
          accountId,
          mode: 'web_quota',
          onEvent: (ev) => {
            if (ev.state === 'scan' && ev.qr) {
              const decoded = Buffer.from(ev.qr, 'base64').toString('utf8');
              const tok = decoded.startsWith(QR_PREFIX) ? decoded.slice(QR_PREFIX.length) : '';
              if (tok) {
                tokenTarget.set(tok, accountId);
                if (outcome !== 'cancel') statusByToken.set(tok, outcome);
              }
            }
          },
        });
        if (outcome === 'cancel') setTimeout(() => manager.cancelLogin(loginId), 12);
        inFlight.push({ loginId, promise });
      } else if (action === 2 && inFlight.length > 0) {
        const victim = inFlight[randInt(inFlight.length)];
        if (victim) manager.cancelLogin(victim.loginId);
      } else if (action === 3 && statusByToken.size > 0) {
        const tokens = [...statusByToken.keys()];
        const tok = tokens[randInt(tokens.length)];
        if (tok) statusByToken.set(tok, 'confirmed');
      } else if (action === 4 && statusByToken.size > 0) {
        const tokens = [...statusByToken.keys()];
        const tok = tokens[randInt(tokens.length)];
        if (tok) statusByToken.set(tok, randInt(2) === 0 ? 'expired' : 'refused');
      } else {
        manager.ensureFreshQuota({ vendor: 'doubao', trigger: 'panel_open' });
      }
      await new Promise((resolve) => setTimeout(resolve, 6));
      assertDiskInvariants();
      if (inFlight.length >= 5 || randInt(3) === 0) {
        const settled = await Promise.allSettled(inFlight.splice(0).map((i) => i.promise));
        expect(settled.every((s) => s.status === 'fulfilled')).toBe(true);
      }
    }

    for (const item of inFlight) manager.cancelLogin(item.loginId);
    await Promise.allSettled(inFlight.splice(0).map((i) => i.promise));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertDiskInvariants();
  });

  it('records rate_limited with Retry-After backoff on Doubao HTTP 429 and failed on network error instead of 30m unsupported', async () => {
    const customFetch: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]);
      const cookie = headers.get('cookie') ?? '';
      if (cookie.includes('rl-1')) {
        return new Response(JSON.stringify({ code: 429, msg: 'too many requests' }), {
          status: 429,
          headers: { 'retry-after': '480' },
        });
      }
      throw new Error('fetch failed: ECONNRESET');
    };
    const home = mkdtempSync(join(tmpdir(), 'cairn-doubao-429-'));
    tempDirs.push(home);
    const baseNow = 1_800_000_000_000;
    const manager = new RunnerAccountsManager({
      home,
      disableHostProbes: false,
      now: () => baseNow,
      doubaoUsageDeps: { fetchImpl: customFetch },
      doubaoWebPollIntervalMs: 5,
      runtimes: {
        doubao: {
          ...defaultRunnerAccountRuntime('doubao'),
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: '/usr/local/bin/doubao',
          }),
          authStatus: async (_inst, opts) => ({
            kind: 'logged_in',
            source: 'test-doubao',
            account: {
              displayName: String(
                (opts as { env?: Record<string, string> } | undefined)?.env
                  ?.DOUBAO_WEB_SESSION_FILE ?? 'Doubao User',
              ),
            },
          }),
          accountUsage: (inst, opts) =>
            readDoubaoAccountUsage(
              inst as AvailableInstallation,
              opts as AccountUsageReadOptions | undefined,
              { fetchImpl: customFetch },
            ),
        },
      },
    });
    managers.push(manager);
    const a1 = manager.ensureAccount('doubao', 'acct_rl', 'RateLimited Doubao');
    const a2 = manager.ensureAccount('doubao', 'acct_net', 'NetworkErr Doubao');
    await manager.snapshot({ forceRefresh: false });

    const s1Path = join(accountDirFor(home, 'doubao', a1.id), 'web-session.json');
    const s2Path = join(accountDirFor(home, 'doubao', a2.id), 'web-session.json');
    writeDoubaoWebSession(
      { cookie: 'sessionid=rl-1', updatedAt: new Date(baseNow).toISOString() },
      s1Path,
    );
    writeDoubaoWebSession(
      { cookie: 'sessionid=net-2', updatedAt: new Date(baseNow).toISOString() },
      s2Path,
    );

    manager.ensureFreshQuota({
      vendor: 'doubao',
      accountIds: [a1.id, a2.id],
      trigger: 'manual_refresh',
    });
    await vi.waitFor(
      () => {
        const accounts = manager.cachedSnapshot().doubao?.accounts ?? [];
        const e1 = accounts.find((a) => a.id === a1.id);
        const e2 = accounts.find((a) => a.id === a2.id);
        expect(e1?.quotaSync?.refreshing).toBe(false);
        expect(e1?.quotaSync?.lastError).toBe('rate_limited');
        expect(e2?.quotaSync?.refreshing).toBe(false);
        expect(e2?.quotaSync?.lastError).toBe('failed');
      },
      { timeout: 4_000, interval: 20 },
    );

    const accounts = manager.cachedSnapshot().doubao?.accounts ?? [];
    const rlSync = accounts.find((a) => a.id === a1.id)?.quotaSync;
    const netSync = accounts.find((a) => a.id === a2.id)?.quotaSync;
    expect(rlSync?.nextRetryAt).toBeGreaterThanOrEqual(baseNow + 480_000);
    expect(netSync?.nextRetryAt).toBe(baseNow + 60_000);
  });
  it('classifies Doubao HTTP 503 as transient failed with 60s backoff instead of 30m unsupported latch and recovers', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-doubao-503-'));
    tempDirs.push(home);
    let nowMs = 1_800_000_000_000;
    let failUpstream = true;
    const customFetch: typeof fetch = async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(DOUBAO_SUMMARY_URL)) {
        if (failUpstream) {
          return new Response('upstream unavailable', { status: 503 });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              window_limit_section: {
                window_limit_groups: [
                  {
                    group_key: 'win_5h',
                    title: '5h Quota',
                    used_percent: 18,
                    end_time: Math.floor((nowMs + 3_600_000) / 1000),
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const manager = new RunnerAccountsManager({
      home,
      disableHostProbes: false,
      now: () => nowMs,
      doubaoUsageDeps: { fetchImpl: customFetch },
      doubaoWebPollIntervalMs: 5,
      runtimes: {
        doubao: {
          ...defaultRunnerAccountRuntime('doubao'),
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: '/usr/local/bin/doubao',
          }),
          authStatus: async () => ({
            kind: 'logged_in',
            source: 'test-doubao',
            account: { displayName: 'Doubao 503 Test' },
          }),
          accountUsage: (inst, opts) =>
            readDoubaoAccountUsage(
              inst as AvailableInstallation,
              opts as AccountUsageReadOptions | undefined,
              { fetchImpl: customFetch },
            ),
        },
      },
    });
    managers.push(manager);
    const acct = manager.ensureAccount('doubao', 'acct_503', 'Doubao 503');
    await manager.snapshot({ forceRefresh: false });

    const sessionPath = join(accountDirFor(home, 'doubao', acct.id), 'web-session.json');
    writeDoubaoWebSession(
      { cookie: 'sessionid=tok-503', updatedAt: new Date(nowMs).toISOString() },
      sessionPath,
    );

    manager.ensureFreshQuota({
      vendor: 'doubao',
      accountIds: [acct.id],
      trigger: 'manual_refresh',
    });
    await vi.waitFor(
      () => {
        const entry = manager.cachedSnapshot().doubao?.accounts.find((a) => a.id === acct.id);
        expect(entry?.quotaSync?.refreshing).toBe(false);
        expect(entry?.quotaSync?.lastError).toBe('failed');
      },
      { timeout: 4_000, interval: 20 },
    );

    const failedEntry = manager.cachedSnapshot().doubao?.accounts.find((a) => a.id === acct.id);
    expect(failedEntry?.quotaSync?.nextRetryAt).toBe(nowMs + 60_000);

    failUpstream = false;
    nowMs += 60_001;
    manager.ensureFreshQuota({
      vendor: 'doubao',
      accountIds: [acct.id],
      trigger: 'panel_open',
    });
    await vi.waitFor(
      () => {
        const entry = manager.cachedSnapshot().doubao?.accounts.find((a) => a.id === acct.id);
        expect(entry?.quotaSync?.refreshing).toBe(false);
        expect(entry?.quotaSync?.lastError).toBeUndefined();
        expect(entry?.usage?.windows.length).toBe(1);
      },
      { timeout: 4_000, interval: 20 },
    );
  });

  it('routine snapshot skips Doubao web quota probe and leaves refresh to ensureFreshQuota', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-doubao-manual-mode-'));
    tempDirs.push(home);
    const usageDepsSeen: boolean[] = [];
    const net = makeMockNet();
    const manager = new RunnerAccountsManager({
      home,
      probeTimeoutMs: 3_000,
      doubaoWebPollIntervalMs: 1,
      doubaoUsageDeps: { fetchImpl: net.fetchImpl },
      runtimes: {
        doubao: {
          ...makeDoubaoRuntime(net),
          accountUsage: async (inst, options, deps) => {
            usageDepsSeen.push(deps !== undefined);
            return readDoubaoAccountUsage(inst, options, deps ?? { fetchImpl: net.fetchImpl });
          },
        },
      },
    });
    managers.push(manager);
    const acct = manager.ensureAccount('doubao', 'acct_manual', 'Doubao Manual');
    writeDoubaoWebSession(
      { cookie: 'sessionid=manual-check', updatedAt: new Date().toISOString() },
      join(accountDirFor(home, 'doubao', acct.id), 'web-session.json'),
    );

    const routineSnap = await manager.snapshot({ forceRefresh: true });
    expect(routineSnap.doubao?.accounts[0]?.state).toBe('signed-in');
    expect(usageDepsSeen).toEqual([]);
    expect(net.summaryCookies).toEqual([]);

    const ensureRes = manager.ensureFreshQuota({
      vendor: 'doubao',
      accountIds: [acct.id],
      trigger: 'panel_open',
    });
    expect(ensureRes.scheduled).toEqual([acct.id]);
    await vi.waitFor(
      () => {
        const entry = manager.cachedSnapshot().doubao?.accounts.find((a) => a.id === acct.id);
        expect(entry?.usage?.windows.length ?? 0).toBeGreaterThanOrEqual(2);
      },
      { timeout: 4_000, interval: 20 },
    );
    expect(usageDepsSeen).toEqual([true]);
  });
});
