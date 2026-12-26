import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, pairedDevice, team } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { issueBrowserSession } from '../src/services/machines/browser-session.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-s123-login-relay';

const disposables: (() => void)[] = [];
afterEach(() => {
  for (const d of disposables.splice(0)) d();
});

function ownerHeaders() {
  return {
    authorization: `Bearer ${OWNER_TOKEN}`,
    'content-type': 'application/json',
  };
}

function attachRunnerStream(
  s: TestServer,
  machineId: string,
  onEvent?: (
    ev: Record<string, unknown>,
    post: (b: Record<string, unknown>) => Promise<Response>,
  ) => void,
) {
  const token = `machine-token-${machineId}-${Math.random().toString(36).slice(2)}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  const seenEvents: Array<Record<string, unknown>> = [];
  const postEvent = (body: Record<string, unknown>, customToken = token) =>
    s.app.request('/api/machine/accounts/login/event', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${customToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
    const rec = ev as Record<string, unknown>;
    seenEvents.push(rec);
    onEvent?.(rec, async (b) => await postEvent(b));
  });
  return { token, seenEvents, release, postEvent };
}

describe('s123 unified account login relay', () => {
  test('deleted antigravity/login/{start,submit,cancel} routes return 404', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const vpsId = insertMachine(s, { name: 'tw-dev' });

    for (const suffix of ['start', 'submit', 'cancel']) {
      const res = await s.app.request(
        `/api/teams/${s.team.id}/machines/${vpsId}/antigravity/login/${suffix}`,
        {
          method: 'POST',
          headers: ownerHeaders(),
          body: JSON.stringify({ loginId: 'l1', code: 'sample-code' }),
        },
      );
      expect(res.status).toBe(404);
    }
  });

  test('a paired device logs in like the owner, cross-team 404, and offline 409', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const vpsId = insertMachine(s, { name: 'tw-dev' });
    s.db.insert(team).values({ id: 'other-team', name: 'Other', createdAt: 1 }).run();
    const foreignId = insertMachine(s, { name: 'Foreign' });
    s.db
      .update(machineTable)
      .set({ teamId: 'other-team' })
      .where(eq(machineTable.id, foreignId))
      .run();
    s.db
      .insert(pairedDevice)
      .values({
        id: 'dev-1',
        teamId: s.team.id,
        name: 'Phone',
        tokenHash: 'syn',
        masked: 'ph',
        createdAt: 1,
      })
      .run();
    const deviceSession = issueBrowserSession(s.db, 'device', 'dev-1');
    const deviceCookie = `cairn_auth=${deviceSession.token}`;

    const devRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/claude/login`,
      {
        method: 'POST',
        headers: {
          cookie: deviceCookie,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ label: 'Work' }),
      },
    );
    expect(devRes.status).toBe(409);

    const foreignRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/${foreignId}/accounts/claude/login`,
      { method: 'POST', headers: ownerHeaders(), body: JSON.stringify({}) },
    );
    expect(foreignRes.status).toBe(404);

    const offlineRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/claude/login`,
      { method: 'POST', headers: ownerHeaders(), body: JSON.stringify({}) },
    );
    expect(offlineRes.status).toBe(409);
  });

  test('drives starting -> open-url -> enter-code -> completed on team stream and GET without logging code', async () => {
    const logs: string[] = [];
    const s = bootServer({
      authToken: OWNER_TOKEN,
      logger: pino({ level: 'trace' }, { write: (line) => logs.push(line) }),
    });
    disposables.push(() => s.dispose());
    const vpsId = insertMachine(s, { name: 'tw-dev' });

    const teamEvents: Array<Record<string, unknown>> = [];
    const unsubTeam = s.hub.subscribe(s.team.id, {
      send: async (payload) => {
        teamEvents.push(payload as Record<string, unknown>);
      },
    });
    disposables.push(unsubTeam);

    const pastedCode = 'RELAY-VERIFICATION-CODE-987654';
    const runner = attachRunnerStream(s, vpsId, (ev, post) => {
      if (ev.type === 'machine.account.login.start') {
        const loginId = ev.loginId as string;
        void (async () => {
          await post({
            loginId,
            vendor: 'claude',
            state: 'open-url',
            url: 'https://claude.ai/oauth/authorize?code_challenge=abc',
            userCode: 'ABCD-1234',
          });
          await post({
            loginId,
            vendor: 'claude',
            state: 'enter-code',
            url: 'https://claude.ai/oauth/authorize?code_challenge=abc',
            userCode: 'ABCD-1234',
          });
        })();
      } else if (ev.type === 'machine.account.login.code') {
        expect(ev.code).toBe(pastedCode);
        const loginId = ev.loginId as string;
        void post({
          loginId,
          vendor: 'claude',
          state: 'completed',
          accountId: 'acct_work_1',
          identity: 'work@example.com',
        });
      }
    });
    disposables.push(runner.release);

    const startRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/claude/login`,
      {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({ label: 'Work Claude' }),
      },
    );
    expect(startRes.status).toBe(202);
    const { loginId } = (await startRes.json()) as { loginId: string };
    expect(typeof loginId).toBe('string');
    expect(loginId.length).toBeGreaterThan(0);

    await new Promise((r) => setTimeout(r, 30));

    const getMid = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/logins/${loginId}`,
      { headers: ownerHeaders() },
    );
    expect(getMid.status).toBe(200);
    expect(await getMid.json()).toMatchObject({
      machineId: vpsId,
      vendor: 'claude',
      loginId,
      state: 'enter-code',
      url: 'https://claude.ai/oauth/authorize?code_challenge=abc',
      userCode: 'ABCD-1234',
    });

    const codeRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/logins/${loginId}/code`,
      {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({ code: pastedCode }),
      },
    );
    expect(codeRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 30));

    const getDone = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/logins/${loginId}`,
      { headers: ownerHeaders() },
    );
    expect(getDone.status).toBe(200);
    expect(await getDone.json()).toMatchObject({
      machineId: vpsId,
      vendor: 'claude',
      loginId,
      state: 'completed',
      accountId: 'acct_work_1',
      identity: 'work@example.com',
    });

    const loginEvents = teamEvents.filter((e) => e.type === 'account_login');
    expect(loginEvents.map((e) => e.state)).toEqual([
      'starting',
      'open-url',
      'enter-code',
      'completed',
    ]);

    expect(logs.join('\n')).not.toContain(pastedCode);
  });

  test('relays a phone-scan login QR PNG from the runner to GET and the team stream', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const vpsId = insertMachine(s, { name: 'tw-dev' });
    const teamEvents: Array<Record<string, unknown>> = [];
    disposables.push(
      s.hub.subscribe(s.team.id, {
        send: async (payload) => {
          teamEvents.push(payload as Record<string, unknown>);
        },
      }),
    );
    const qr =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const runner = attachRunnerStream(s, vpsId, (ev, post) => {
      if (ev.type === 'machine.account.login.start') {
        void post({ loginId: ev.loginId as string, vendor: 'doubao', state: 'scan', qr });
      }
    });
    disposables.push(runner.release);

    const startRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/doubao/login`,
      { method: 'POST', headers: ownerHeaders(), body: JSON.stringify({}) },
    );
    expect(startRes.status).toBe(202);
    const { loginId } = (await startRes.json()) as { loginId: string };
    await new Promise((r) => setTimeout(r, 30));

    const got = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/logins/${loginId}`,
      { headers: ownerHeaders() },
    );
    expect(await got.json()).toMatchObject({ vendor: 'doubao', state: 'scan', qr });
    expect(
      teamEvents.filter((e) => e.type === 'account_login').map((e) => [e.state, e.qr]),
    ).toEqual([
      ['starting', undefined],
      ['scan', qr],
    ]);

    const rejected = await runner.postEvent({
      loginId,
      vendor: 'doubao',
      state: 'scan',
      qr: Buffer.from('not a png at all, just text').toString('base64'),
    });
    expect(rejected.status).toBe(400);
  });

  test('a runner cannot hand the owner a non-https or off-vendor sign-in URL', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const vpsId = insertMachine(s, { name: 'tw-dev' });
    const posted: Response[] = [];
    const runner = attachRunnerStream(s, vpsId, (ev, post) => {
      if (ev.type !== 'machine.account.login.start') return;
      const loginId = ev.loginId as string;
      void (async () => {
        for (const url of [
          'javascript:alert(document.cookie)',
          'data:text/html,<script>alert(1)</script>',
          'https://claude.ai.evil.example/oauth/authorize',
        ]) {
          posted.push(await post({ loginId, vendor: 'claude', state: 'open-url', url }));
        }
      })();
    });
    disposables.push(runner.release);

    const startRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/claude/login`,
      { method: 'POST', headers: ownerHeaders(), body: JSON.stringify({}) },
    );
    const { loginId } = (await startRes.json()) as { loginId: string };
    await new Promise((r) => setTimeout(r, 50));

    expect(posted.map((r) => r.status)).toEqual([400, 400, 400]);
    const got = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/logins/${loginId}`,
      { headers: ownerHeaders() },
    );
    expect(((await got.json()) as { url?: string }).url).toBeUndefined();
  });

  test('cancel relays to runner and transitions state to cancelled', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const vpsId = insertMachine(s, { name: 'tw-dev' });
    const runner = attachRunnerStream(s, vpsId);
    disposables.push(runner.release);

    const startRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/codex/login`,
      {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({ accountId: 'acct_existing' }),
      },
    );
    expect(startRes.status).toBe(202);
    const { loginId } = (await startRes.json()) as { loginId: string };
    expect(runner.seenEvents[0]).toMatchObject({
      type: 'machine.account.login.start',
      loginId,
      vendor: 'codex',
      accountId: 'acct_existing',
    });

    const cancelRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/logins/${loginId}/cancel`,
      { method: 'POST', headers: ownerHeaders() },
    );
    expect(cancelRes.status).toBe(200);
    expect(
      runner.seenEvents.some(
        (e) => e.type === 'machine.account.login.cancel' && e.loginId === loginId,
      ),
    ).toBe(true);

    const getRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/${vpsId}/accounts/logins/${loginId}`,
      { headers: ownerHeaders() },
    );
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toMatchObject({ state: 'cancelled' });
  });
});
