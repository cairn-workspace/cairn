import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COMPOSIO_API_KEY_SECRET,
  type ComposioApps,
  type MachineAccountsCapabilities,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine, secret } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  COMPOSIO_TOOLKIT_CACHE_TTL_MS,
  invalidateComposioToolkitCache,
  listComposioToolkits,
  saveComposioKey,
} from '../src/services/integrations/composio.js';
import {
  type PiProviderAuthFactory,
  ServerAccountsManager,
} from '../src/services/machines/server-host-accounts.js';
import { bootServer, req, type TestServer } from './helpers.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function writeServerAccountsState(
  dataDir: string,
  accounts: Record<
    string,
    {
      id: string;
      label: string;
      identity?: string;
      paused: boolean;
      limitedUntil?: number;
      cooldownUntil?: number;
    }
  >,
  order: string[],
  activeAccountId: string | null = order[0] ?? null,
): void {
  const rootDir = join(dataDir, 'server-accounts');
  mkdirSync(rootDir, { recursive: true });
  writeFileSync(
    join(rootDir, 'state.json'),
    JSON.stringify({
      version: 1,
      deviceId: 'test-device',
      vendors: {
        codex: { activeAccountId, order, accounts },
        xai: { activeAccountId: null, order: [], accounts: {} },
        copilot: { activeAccountId: null, order: [], accounts: {} },
      },
    }),
  );
}

function writeAuthFile(
  dataDir: string,
  vendor: 'codex' | 'xai' | 'copilot',
  accountId: string,
  content: string,
): string {
  const dir = join(dataDir, 'server-accounts', vendor, accountId);
  mkdirSync(dir, { recursive: true });
  const authPath = join(dir, 'auth.json');
  writeFileSync(authPath, content, 'utf8');
  return authPath;
}

describe('M2a F4: fast cached server-host accounts & conditional GET', () => {
  const tempDirs: string[] = [];
  const servers: TestServer[] = [];

  afterEach(() => {
    for (const s of servers.splice(0)) s.dispose();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('snapshot() never invokes piProviderAuthFactory and matches auth.json parity cases', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cairn-f4-parity-'));
    tempDirs.push(dataDir);
    let currentNow = 1_700_000_000_000;

    writeServerAccountsState(
      dataDir,
      {
        oauth_valid: {
          id: 'oauth_valid',
          label: 'OAuth Valid',
          identity: 'valid@example.com',
          paused: false,
        },
        oauth_exp_refresh: {
          id: 'oauth_exp_refresh',
          label: 'OAuth Expired With Refresh',
          paused: false,
        },
        oauth_exp_no_refresh: {
          id: 'oauth_exp_no_refresh',
          label: 'OAuth Expired No Refresh',
          paused: false,
        },
        api_key_valid: { id: 'api_key_valid', label: 'API Key', paused: false },
        bom_prefixed: { id: 'bom_prefixed', label: 'BOM Prefixed', paused: false },
        missing_file: { id: 'missing_file', label: 'Missing', paused: false },
        corrupt_file: { id: 'corrupt_file', label: 'Corrupt', paused: false },
        limited_acct: {
          id: 'limited_acct',
          label: 'Limited',
          paused: false,
          limitedUntil: currentNow + 60_000,
        },
      },
      [
        'oauth_valid',
        'oauth_exp_refresh',
        'oauth_exp_no_refresh',
        'api_key_valid',
        'bom_prefixed',
        'missing_file',
        'corrupt_file',
        'limited_acct',
      ],
    );

    writeAuthFile(
      dataDir,
      'codex',
      'oauth_valid',
      JSON.stringify({
        'openai-codex': {
          type: 'oauth',
          access: 'tok-valid',
          refresh: 'ref-valid',
          expires: currentNow + 60_000,
        },
      }),
    );
    writeAuthFile(
      dataDir,
      'codex',
      'oauth_exp_refresh',
      JSON.stringify({
        'openai-codex': {
          type: 'oauth',
          access: 'tok-exp',
          refresh: 'ref-still-valid',
          expires: currentNow - 1_000,
        },
      }),
    );
    writeAuthFile(
      dataDir,
      'codex',
      'oauth_exp_no_refresh',
      JSON.stringify({
        'openai-codex': {
          type: 'oauth',
          access: 'tok-exp-noref',
          expires: currentNow - 1_000,
        },
      }),
    );
    writeAuthFile(
      dataDir,
      'codex',
      'api_key_valid',
      JSON.stringify({
        'openai-codex': { type: 'api_key', key: 'sk-test-123' },
      }),
    );
    writeAuthFile(
      dataDir,
      'codex',
      'bom_prefixed',
      `\uFEFF${JSON.stringify({ 'openai-codex': { type: 'api_key', key: 'sk-bom-456' } })}`,
    );
    writeAuthFile(dataDir, 'codex', 'corrupt_file', '{not-valid-json');
    writeAuthFile(
      dataDir,
      'codex',
      'limited_acct',
      JSON.stringify({
        'openai-codex': {
          type: 'oauth',
          access: 'tok-limited',
          refresh: 'ref-limited',
          expires: currentNow + 120_000,
        },
      }),
    );

    let factoryCalls = 0;
    const piProviderAuthFactory: PiProviderAuthFactory = async () => {
      factoryCalls += 1;
      throw new Error('snapshot must not invoke piProviderAuthFactory');
    };

    const mgr = new ServerAccountsManager({
      dataDir,
      piProviderAuthFactory,
      now: () => currentNow,
    });

    const snap1 = await mgr.snapshot();
    expect(factoryCalls).toBe(0);
    const byId = new Map((snap1.codex?.accounts ?? []).map((a) => [a.id, a]));
    expect(byId.get('oauth_valid')?.state).toBe('signed-in');
    expect(byId.get('oauth_valid')?.identity).toBe('valid@example.com');
    expect(byId.get('oauth_exp_refresh')?.state).toBe('signed-in');
    expect(byId.get('oauth_exp_no_refresh')?.state).toBe('signed-out');
    expect(byId.get('api_key_valid')?.state).toBe('signed-in');
    expect(byId.get('bom_prefixed')?.state).toBe('signed-in');
    expect(byId.get('missing_file')?.state).toBe('signed-out');
    expect(byId.get('corrupt_file')?.state).toBe('signed-out');
    expect(byId.get('limited_acct')?.state).toBe('limited');

    currentNow += 60_001;
    const snap2 = await mgr.snapshot();
    expect(factoryCalls).toBe(0);
    const limitedAfter = snap2.codex?.accounts.find((a) => a.id === 'limited_acct');
    expect(limitedAfter?.state).toBe('signed-in');
  });

  test('external auth.json overwrites and deletions are detected accurately by snapshot()', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cairn-f4-external-'));
    tempDirs.push(dataDir);

    writeServerAccountsState(
      dataDir,
      { acct_a: { id: 'acct_a', label: 'Account A', paused: false } },
      ['acct_a'],
    );
    const authPath = writeAuthFile(
      dataDir,
      'codex',
      'acct_a',
      JSON.stringify({ 'openai-codex': { type: 'api_key', key: 'k1234567' } }),
    );
    const past = new Date(Date.now() - 5_000);
    utimesSync(authPath, past, past);

    const mgr = new ServerAccountsManager({ dataDir });
    expect((await mgr.snapshot()).codex?.accounts[0]?.state).toBe('signed-in');
    expect((await mgr.snapshot()).codex?.accounts[0]?.state).toBe('signed-in');

    writeFileSync(
      authPath,
      JSON.stringify({ 'openai-codex': { type: 'api_key', key: '' } }),
      'utf8',
    );
    expect((await mgr.snapshot()).codex?.accounts[0]?.state).toBe('signed-out');

    writeFileSync(
      authPath,
      JSON.stringify({ 'openai-codex': { type: 'api_key', key: 'k7654321' } }),
      'utf8',
    );
    expect((await mgr.snapshot()).codex?.accounts[0]?.state).toBe('signed-in');

    rmSync(authPath, { force: true });
    expect((await mgr.snapshot()).codex?.accounts[0]?.state).toBe('signed-out');
  });

  test('GET /machines/server/accounts supports conditionalGet 304 and busts ETag on mutations', async () => {
    let loginCalls = 0;
    const piProviderAuthFactory: PiProviderAuthFactory = async (paths) => ({
      async status() {
        throw new Error('status must not be called by snapshot');
      },
      async login(providerId) {
        loginCalls += 1;
        writeFileSync(
          paths.authPath,
          JSON.stringify({
            [providerId]: {
              type: 'oauth',
              access: `tok-${loginCalls}`,
              refresh: `ref-${loginCalls}`,
              expires: Date.now() + 3_600_000,
            },
          }),
          'utf8',
        );
        return {
          providerId,
          configured: true,
          method: 'oauth',
          label: `user${loginCalls}@example.com`,
        };
      },
      async logout() {},
    });

    const s = bootServer({ piProviderAuthFactory });
    servers.push(s);

    const url = `/api/teams/${s.team.id}/machines/server/accounts`;
    const first = await req(s.app, 'GET', url);
    expect(first.status).toBe(200);
    const etag1 = first.headers.get('etag');
    expect(etag1).toMatch(/^W\/"[a-f0-9]+"$/);
    expect(first.headers.get('cache-control')).toBe('private, no-cache');

    const notModified = await s.app.request(url, {
      method: 'GET',
      headers: { 'if-none-match': etag1 ?? '' },
    });
    expect(notModified.status).toBe(304);

    const login1 = s.ctx.serverAccounts?.startLogin({
      teamId: s.team.id,
      vendor: 'codex',
      label: 'First',
    });
    const login2 = s.ctx.serverAccounts?.startLogin({
      teamId: s.team.id,
      vendor: 'codex',
      label: 'Second',
    });
    expect(login1?.loginId).toBeTruthy();
    expect(login2?.loginId).toBeTruthy();

    await expect
      .poll(
        () =>
          s.ctx.serverAccounts?.getLogin({ teamId: s.team.id, loginId: login1?.loginId ?? '' })
            .state,
      )
      .toBe('completed');
    await expect
      .poll(
        () =>
          s.ctx.serverAccounts?.getLogin({ teamId: s.team.id, loginId: login2?.loginId ?? '' })
            .state,
      )
      .toBe('completed');

    const afterLogin = await s.app.request(url, {
      method: 'GET',
      headers: { 'if-none-match': etag1 ?? '' },
    });
    expect(afterLogin.status).toBe(200);
    const etag2 = afterLogin.headers.get('etag');
    expect(etag2).not.toBe(etag1);
    const bodyAfterLogin = (await afterLogin.json()) as { accounts: MachineAccountsCapabilities };
    const accounts = bodyAfterLogin.accounts.codex?.accounts ?? [];
    expect(accounts).toHaveLength(2);
    expect(accounts.every((a) => a.state === 'signed-in')).toBe(true);
    const [acct1, acct2] = accounts;
    expect(acct1).toBeDefined();
    expect(acct2).toBeDefined();
    if (acct1 === undefined || acct2 === undefined) throw new Error('expected two accounts');

    s.ctx.serverAccounts?.setActive(s.team.id, 'codex', acct2.id);
    const afterActive = await s.app.request(url, {
      method: 'GET',
      headers: { 'if-none-match': etag2 ?? '' },
    });
    expect(afterActive.status).toBe(200);
    const etag3 = afterActive.headers.get('etag');
    expect(etag3).not.toBe(etag2);

    s.ctx.serverAccounts?.patchAccount(s.team.id, 'codex', acct2.id, {
      label: 'Renamed',
      paused: true,
    });
    const afterPatch = await s.app.request(url, {
      method: 'GET',
      headers: { 'if-none-match': etag3 ?? '' },
    });
    expect(afterPatch.status).toBe(200);
    const etag4 = afterPatch.headers.get('etag');
    expect(etag4).not.toBe(etag3);

    s.ctx.serverAccounts?.setOrder(s.team.id, 'codex', [acct2.id, acct1.id]);
    const afterOrder = await s.app.request(url, {
      method: 'GET',
      headers: { 'if-none-match': etag4 ?? '' },
    });
    expect(afterOrder.status).toBe(200);
    const etag5 = afterOrder.headers.get('etag');
    expect(etag5).not.toBe(etag4);

    s.ctx.serverAccounts?.deleteAccount(s.team.id, 'codex', acct2.id);
    const afterDelete = await s.app.request(url, {
      method: 'GET',
      headers: { 'if-none-match': etag5 ?? '' },
    });
    expect(afterDelete.status).toBe(200);
    const etag6 = afterDelete.headers.get('etag');
    expect(etag6).not.toBe(etag5);
    const finalBody = (await afterDelete.json()) as { accounts: MachineAccountsCapabilities };
    expect(finalBody.accounts.codex?.accounts).toHaveLength(1);
    expect(loginCalls).toBe(2);
  });

  test('GET /machines/:runnerId/accounts supports conditionalGet 304', async () => {
    const s = bootServer();
    servers.push(s);
    const machineId = newRecordId();
    s.db
      .insert(machine)
      .values({
        id: machineId,
        teamId: s.team.id,
        name: 'runner-etag',
        online: true,
        kind: 'remote',
        lastSeenAt: nowMs(),
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            codex: {
              activeAccountId: 'personal',
              accounts: [{ id: 'personal', label: 'Personal', state: 'signed-in', paused: false }],
            },
          },
        },
      })
      .run();

    const url = `/api/teams/${s.team.id}/machines/${machineId}/accounts`;
    const first = await req(s.app, 'GET', url);
    expect(first.status).toBe(200);
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^W\/"[a-f0-9]+"$/);

    const second = await s.app.request(url, {
      method: 'GET',
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(second.status).toBe(304);
  });
});

describe('M2a F5: Composio toolkit TTL cache, single-flight dedupe, invalidation & conditional GET', () => {
  const servers: TestServer[] = [];

  afterEach(() => {
    invalidateComposioToolkitCache();
    for (const s of servers.splice(0)) s.dispose();
  });

  test('caches multi-page /toolkits crawls across GET requests and returns 304 via conditionalGet', async () => {
    let toolkitRequests = 0;
    const s = bootServer({
      mcpFetch: async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.pathname.endsWith('/toolkits')) {
          if (url.searchParams.get('limit') === '1') {
            return jsonResponse({ items: [], next_cursor: null });
          }
          toolkitRequests += 1;
          const cursor = url.searchParams.get('cursor');
          if (cursor === null) {
            return jsonResponse({
              items: [{ slug: 'gmail', name: 'Gmail', auth_schemes: ['OAUTH2'] }],
              next_cursor: 'page-2',
            });
          }
          return jsonResponse({
            items: [{ slug: 'github', name: 'GitHub', auth_schemes: ['OAUTH2'] }],
            next_cursor: null,
          });
        }
        return jsonResponse({}, 404);
      },
    });
    servers.push(s);

    const putKey = await req(s.app, 'PUT', `/api/teams/${s.team.id}/mcp-connectors/composio/key`, {
      apiKey: 'composio-key-page-cache',
    });
    expect(putKey.status).toBe(200);

    const url = `/api/teams/${s.team.id}/mcp-connectors/composio`;
    const first = await req(s.app, 'GET', url);
    expect(first.status).toBe(200);
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^W\/"[a-f0-9]+"$/);
    expect(first.headers.get('cache-control')).toBe('private, no-cache');
    const firstBody = (await first.json()) as ComposioApps;
    expect(firstBody.configured).toBe(true);
    expect(firstBody.apps.map((a) => a.slug)).toEqual(['gmail', 'github']);
    expect(toolkitRequests).toBe(2);

    const second = await req(s.app, 'GET', url);
    expect(second.status).toBe(200);
    expect(((await second.json()) as ComposioApps).apps.map((a) => a.slug)).toEqual([
      'gmail',
      'github',
    ]);
    expect(toolkitRequests).toBe(2);

    const notModified = await s.app.request(url, {
      method: 'GET',
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(notModified.status).toBe(304);
    expect(toolkitRequests).toBe(2);
  });

  test('coalesces 5 concurrent GET /composio requests into 1 upstream crawl and returns cloned arrays', async () => {
    let toolkitRequests = 0;
    const gate = deferred<void>();
    const s = bootServer({
      mcpFetch: async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.pathname.endsWith('/toolkits')) {
          if (url.searchParams.get('limit') === '1') {
            return jsonResponse({ items: [], next_cursor: null });
          }
          toolkitRequests += 1;
          await gate.promise;
          return jsonResponse({
            items: [{ slug: 'slack', name: 'Slack', auth_schemes: ['OAUTH2'] }],
            next_cursor: null,
          });
        }
        return jsonResponse({}, 404);
      },
    });
    servers.push(s);

    await req(s.app, 'PUT', `/api/teams/${s.team.id}/mcp-connectors/composio/key`, {
      apiKey: 'composio-key-dedupe',
    });

    const url = `/api/teams/${s.team.id}/mcp-connectors/composio`;
    const pending = Array.from({ length: 5 }, () => req(s.app, 'GET', url));
    gate.resolve();
    const responses = await Promise.all(pending);
    for (const res of responses) {
      expect(res.status).toBe(200);
      const body = (await res.json()) as ComposioApps;
      expect(body.apps.map((a) => a.slug)).toEqual(['slack']);
    }
    expect(toolkitRequests).toBe(1);

    const direct1 = await listComposioToolkits(
      { db: s.db, box: s.ctx.secretBox, fetch: s.ctx.mcpFetch ?? globalThis.fetch },
      s.team.id,
    );
    direct1.pop();
    const direct2 = await listComposioToolkits(
      { db: s.db, box: s.ctx.secretBox, fetch: s.ctx.mcpFetch ?? globalThis.fetch },
      s.team.id,
    );
    expect(direct2.map((t) => t.slug)).toEqual(['slack']);
    expect(toolkitRequests).toBe(1);
  });

  test('expires cache after COMPOSIO_TOOLKIT_CACHE_TTL_MS and does not cache transient failures', async () => {
    let clock = 1_700_000_000_000;
    let calls = 0;
    let shouldFail = true;
    const s = bootServer();
    servers.push(s);

    const fakeFetch: typeof fetch = async () => {
      calls += 1;
      if (shouldFail) {
        return jsonResponse({ error: 'rate limited' }, 429);
      }
      return jsonResponse({
        items: [{ slug: `app-${calls}`, name: `App ${calls}`, auth_schemes: ['OAUTH2'] }],
        next_cursor: null,
      });
    };

    const deps = {
      db: s.db,
      box: s.ctx.secretBox,
      fetch: fakeFetch,
      now: () => clock,
    };
    saveComposioKey(deps, s.team.id, 'composio-key-ttl');

    await expect(listComposioToolkits(deps, s.team.id)).rejects.toThrow();
    expect(calls).toBe(1);

    shouldFail = false;
    const firstOk = await listComposioToolkits(deps, s.team.id);
    expect(firstOk.map((t) => t.slug)).toEqual(['app-2']);
    expect(calls).toBe(2);

    clock += COMPOSIO_TOOLKIT_CACHE_TTL_MS - 1;
    const warm = await listComposioToolkits(deps, s.team.id);
    expect(warm.map((t) => t.slug)).toEqual(['app-2']);
    expect(calls).toBe(2);

    clock += 1;
    const refreshed = await listComposioToolkits(deps, s.team.id);
    expect(refreshed.map((t) => t.slug)).toEqual(['app-3']);
    expect(calls).toBe(3);
  });

  test('invalidates cache on PUT/DELETE /composio/key and PATCH/DELETE /secrets/:sid and guards in-flight races', async () => {
    let crawlCount = 0;
    let firstCrawlGate: ReturnType<typeof deferred<void>> | null = null;
    const s = bootServer({
      mcpFetch: async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.pathname.endsWith('/toolkits')) {
          if (url.searchParams.get('limit') === '1') {
            return jsonResponse({ items: [], next_cursor: null });
          }
          crawlCount += 1;
          const run = crawlCount;
          if (run === 1 && firstCrawlGate !== null) {
            await firstCrawlGate.promise;
          }
          return jsonResponse({
            items: [{ slug: `app-v${run}`, name: `App v${run}`, auth_schemes: ['OAUTH2'] }],
            next_cursor: null,
          });
        }
        return jsonResponse({}, 404);
      },
    });
    servers.push(s);

    await req(s.app, 'PUT', `/api/teams/${s.team.id}/mcp-connectors/composio/key`, {
      apiKey: 'composio-key-v1',
    });

    firstCrawlGate = deferred<void>();
    const staleInFlight = req(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors/composio`);
    await expect.poll(() => crawlCount).toBe(1);

    await req(s.app, 'PUT', `/api/teams/${s.team.id}/mcp-connectors/composio/key`, {
      apiKey: 'composio-key-v1',
    });
    firstCrawlGate.resolve();
    const staleRes = await staleInFlight;
    expect(staleRes.status).toBe(200);
    expect(((await staleRes.json()) as ComposioApps).apps.map((a) => a.slug)).toEqual(['app-v1']);

    const postRotate = await req(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors/composio`);
    expect(((await postRotate.json()) as ComposioApps).apps.map((a) => a.slug)).toEqual(['app-v2']);
    expect(crawlCount).toBe(2);

    const secretRow = s.db
      .select({ id: secret.id })
      .from(secret)
      .where(eq(secret.name, COMPOSIO_API_KEY_SECRET))
      .get();
    expect(secretRow).toBeDefined();

    const patchRes = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/secrets/${secretRow?.id ?? ''}`,
      { value: 'composio-key-v2' },
    );
    expect(patchRes.status).toBe(200);

    const postPatch = await req(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors/composio`);
    expect(((await postPatch.json()) as ComposioApps).apps.map((a) => a.slug)).toEqual(['app-v3']);
    expect(crawlCount).toBe(3);

    const delSecretRes = await req(
      s.app,
      'DELETE',
      `/api/teams/${s.team.id}/secrets/${secretRow?.id ?? ''}`,
    );
    expect(delSecretRes.status).toBe(204);

    const unconfigured = await req(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors/composio`);
    expect(await unconfigured.json()).toEqual({ configured: false, apps: [] });

    await req(s.app, 'PUT', `/api/teams/${s.team.id}/mcp-connectors/composio/key`, {
      apiKey: 'composio-key-v2',
    });
    const postReadd = await req(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors/composio`);
    expect(((await postReadd.json()) as ComposioApps).apps.map((a) => a.slug)).toEqual(['app-v4']);
    expect(crawlCount).toBe(4);

    const delKey = await req(
      s.app,
      'DELETE',
      `/api/teams/${s.team.id}/mcp-connectors/composio/key`,
    );
    expect(delKey.status).toBe(204);
    const afterDelKey = await req(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors/composio`);
    expect(await afterDelKey.json()).toEqual({ configured: false, apps: [] });
  });

  test('connector mutations update GET /composio status and ETag without re-fetching /toolkits', async () => {
    let toolkitCrawls = 0;
    const s = bootServer({
      mcpFetch: async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.pathname.endsWith('/toolkits')) {
          if (url.searchParams.get('limit') === '1') {
            return jsonResponse({ items: [], next_cursor: null });
          }
          toolkitCrawls += 1;
          return jsonResponse({
            items: [{ slug: 'gmail', name: 'Gmail', auth_schemes: ['OAUTH2'] }],
            next_cursor: null,
          });
        }
        if (url.pathname.endsWith('/tool_router/session')) {
          return jsonResponse({
            session_id: 'sess-1',
            mcp: { url: 'https://mcp.composio.dev/s/sess-1' },
          });
        }
        if (url.pathname.endsWith('/connected_accounts')) {
          return jsonResponse({ items: [] });
        }
        if (url.pathname.endsWith('/tool_router/session/sess-1/link')) {
          return jsonResponse({
            redirect_url: 'https://connect.composio.dev/auth/1',
            connected_account_id: 'ca-1',
          });
        }
        if (url.pathname.endsWith('/connected_accounts/ca-1') && request.method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        return jsonResponse({}, 404);
      },
    });
    servers.push(s);

    await req(s.app, 'PUT', `/api/teams/${s.team.id}/mcp-connectors/composio/key`, {
      apiKey: 'composio-key-live-conn',
    });

    const url = `/api/teams/${s.team.id}/mcp-connectors/composio`;
    const beforeConnect = await req(s.app, 'GET', url);
    const etagBefore = beforeConnect.headers.get('etag');
    expect(((await beforeConnect.json()) as ComposioApps).apps[0]?.connector).toBeNull();
    expect(toolkitCrawls).toBe(1);

    const connectRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/mcp-connectors/composio/connect`,
      { slug: 'gmail' },
    );
    expect(connectRes.status).toBe(200);
    const connectBody = (await connectRes.json()) as {
      status: string;
      connector: { id: string; status: string };
    };
    expect(connectBody.status).toBe('redirect');
    expect(toolkitCrawls).toBe(1);

    const afterConnect = await s.app.request(url, {
      method: 'GET',
      headers: { 'if-none-match': etagBefore ?? '' },
    });
    expect(afterConnect.status).toBe(200);
    const etagAfterConnect = afterConnect.headers.get('etag');
    expect(etagAfterConnect).not.toBe(etagBefore);
    const appsAfterConnect = (await afterConnect.json()) as ComposioApps;
    expect(appsAfterConnect.apps[0]?.connector?.id).toBe(connectBody.connector.id);
    expect(appsAfterConnect.apps[0]?.connector?.status).toBe('needs_auth');
    expect(toolkitCrawls).toBe(1);

    const delConnector = await req(
      s.app,
      'DELETE',
      `/api/teams/${s.team.id}/mcp-connectors/${connectBody.connector.id}`,
    );
    expect(delConnector.status).toBe(204);

    const afterDelete = await s.app.request(url, {
      method: 'GET',
      headers: { 'if-none-match': etagAfterConnect ?? '' },
    });
    expect(afterDelete.status).toBe(200);
    expect(afterDelete.headers.get('etag')).not.toBe(etagAfterConnect);
    expect(((await afterDelete.json()) as ComposioApps).apps[0]?.connector).toBeNull();
    expect(toolkitCrawls).toBe(1);
  });

  test('PATCH /secrets/:sid renaming composio.api-key away invalidates cache and guards mid-flight /toolkits crawls', async () => {
    let crawlCount = 0;
    let crawlGate: ReturnType<typeof deferred<void>> | null = null;
    const s = bootServer({
      mcpFetch: async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.pathname.endsWith('/toolkits')) {
          if (url.searchParams.get('limit') === '1') {
            return jsonResponse({ items: [], next_cursor: null });
          }
          crawlCount += 1;
          const run = crawlCount;
          if (crawlGate !== null) {
            const gate = crawlGate;
            crawlGate = null;
            await gate.promise;
          }
          return jsonResponse({
            items: [{ slug: `app-v${run}`, name: `App v${run}`, auth_schemes: ['OAUTH2'] }],
            next_cursor: null,
          });
        }
        return jsonResponse({}, 404);
      },
    });
    servers.push(s);

    const composioUrl = `/api/teams/${s.team.id}/mcp-connectors/composio`;
    const keyUrl = `/api/teams/${s.team.id}/mcp-connectors/composio/key`;
    const put1 = await req(s.app, 'PUT', keyUrl, { apiKey: 'composio-key-rename' });
    expect(put1.status).toBe(200);

    const secretRow = s.db
      .select({ id: secret.id })
      .from(secret)
      .where(eq(secret.name, COMPOSIO_API_KEY_SECRET))
      .get();
    expect(secretRow).toBeDefined();
    if (secretRow === undefined) throw new Error('expected composio secret row');

    const warm1 = await req(s.app, 'GET', composioUrl);
    expect(warm1.status).toBe(200);
    expect(((await warm1.json()) as ComposioApps).apps.map((a) => a.slug)).toEqual(['app-v1']);
    expect(crawlCount).toBe(1);

    const warm2 = await req(s.app, 'GET', composioUrl);
    expect(warm2.status).toBe(200);
    expect(((await warm2.json()) as ComposioApps).apps.map((a) => a.slug)).toEqual(['app-v1']);
    expect(crawlCount).toBe(1);

    const renameRes = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/secrets/${secretRow.id}`, {
      name: 'ARCHIVED_COMPOSIO_KEY',
    });
    expect(renameRes.status).toBe(200);

    const unconfigured = await req(s.app, 'GET', composioUrl);
    expect(await unconfigured.json()).toEqual({ configured: false, apps: [] });

    s.db
      .update(secret)
      .set({ name: COMPOSIO_API_KEY_SECRET })
      .where(eq(secret.id, secretRow.id))
      .run();

    const afterRestore = await req(s.app, 'GET', composioUrl);
    expect(afterRestore.status).toBe(200);
    expect(((await afterRestore.json()) as ComposioApps).apps.map((a) => a.slug)).toEqual([
      'app-v2',
    ]);
    expect(crawlCount).toBe(2);

    const put2 = await req(s.app, 'PUT', keyUrl, { apiKey: 'composio-key-rename-inflight' });
    expect(put2.status).toBe(200);

    const inflightGate = deferred<void>();
    crawlGate = inflightGate;
    const inflightGet = req(s.app, 'GET', composioUrl);
    await expect.poll(() => crawlCount).toBe(3);

    const renameInflight = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/secrets/${secretRow.id}`,
      { name: 'ARCHIVED_COMPOSIO_KEY_INFLIGHT' },
    );
    expect(renameInflight.status).toBe(200);

    inflightGate.resolve();
    const inflightRes = await inflightGet;
    expect(inflightRes.status).toBe(200);
    expect(((await inflightRes.json()) as ComposioApps).apps.map((a) => a.slug)).toEqual([
      'app-v3',
    ]);

    s.db
      .update(secret)
      .set({ name: COMPOSIO_API_KEY_SECRET })
      .where(eq(secret.id, secretRow.id))
      .run();

    const afterInflightRestore = await req(s.app, 'GET', composioUrl);
    expect(afterInflightRestore.status).toBe(200);
    expect(((await afterInflightRestore.json()) as ComposioApps).apps.map((a) => a.slug)).toEqual([
      'app-v4',
    ]);
    expect(crawlCount).toBe(4);

    const renameAgain = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/secrets/${secretRow.id}`,
      { name: 'ARCHIVED_COMPOSIO_KEY_FINAL' },
    );
    expect(renameAgain.status).toBe(200);

    const resaveSameKey = await req(s.app, 'PUT', keyUrl, {
      apiKey: 'composio-key-rename-inflight',
    });
    expect(resaveSameKey.status).toBe(200);

    const afterResave = await req(s.app, 'GET', composioUrl);
    expect(afterResave.status).toBe(200);
    expect(((await afterResave.json()) as ComposioApps).apps.map((a) => a.slug)).toEqual([
      'app-v5',
    ]);
    expect(crawlCount).toBe(5);
  });
});
