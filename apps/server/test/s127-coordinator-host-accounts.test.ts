import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderLoginInteraction, ProviderLoginOptions } from '@botiverse/oar';
import type { AccountLoginPayload, MachineAccountsCapabilities } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { coordinatorProviders } from '../src/coordinator/credentials.js';
import { pairedDevice, routingRule } from '../src/db/schema.js';
import { issueBrowserSession } from '../src/services/browser-session.js';
import { setCoordinatorInServer } from '../src/services/coordinator-context.js';
import { coordinatorRoute } from '../src/services/coordinator-route.js';
import {
  buildPiAgentCredential,
  syncCoordinatorPiAgentDir,
} from '../src/services/oar-pi-agent-dir.js';
import { getModelSources, taskRunnableSources } from '../src/services/providers.js';
import { defaultCoordinatorChoice } from '../src/services/routing-rules.js';
import { bootServer, type TestServer } from './helpers.js';

function watchTeamEvents(s: TestServer) {
  const events: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    pred: (ev: Record<string, unknown>) => boolean;
    resolve: (ev: Record<string, unknown>) => void;
  }> = [];
  const unsub = s.hub.subscribe(s.team.id, {
    send: async (payload) => {
      const ev = payload as Record<string, unknown>;
      events.push(ev);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w?.pred(ev)) {
          waiters.splice(i, 1);
          w.resolve(ev);
        }
      }
    },
  });
  return {
    next(pred: (ev: Record<string, unknown>) => boolean, timeoutMs = 5_000) {
      const hit = events.find(pred);
      if (hit !== undefined) return Promise.resolve(hit);
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const entry = { pred, resolve };
        waiters.push(entry);
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for team event; seen=${JSON.stringify(events)}`));
        }, timeoutMs);
        timer.unref?.();
      });
    },
    close() {
      unsub();
    },
  };
}

const OWNER_TOKEN = 'owner-token-s127-server-host';

interface FakePiAuth {
  status: (providerId: string) => Promise<{
    providerId: string;
    configured: boolean;
    method?: 'oauth' | 'api_key';
    label?: string;
    subscription?: boolean;
  }>;
  login: (
    providerId: string,
    method: 'oauth' | 'api_key',
    interaction: ProviderLoginInteraction,
    options?: ProviderLoginOptions,
  ) => Promise<{
    providerId: string;
    configured: boolean;
    method?: 'oauth' | 'api_key';
    label?: string;
    subscription?: boolean;
  }>;
  logout: (providerId: string) => Promise<void>;
}

function ownerHeaders(): Record<string, string> {
  return {
    authorization: `Bearer ${OWNER_TOKEN}`,
    'content-type': 'application/json',
  };
}

describe('s127: server-host accounts for Coordinator pi runtime (codex, xai, copilot)', () => {
  const servers: TestServer[] = [];

  afterEach(() => {
    setCoordinatorInServer(false);
    for (const s of servers.splice(0)) s.dispose();
  });

  test('GET /api/teams/:id/machines/server/accounts lists codex, xai, and copilot slots and rejects runner-only vendors on server host', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    servers.push(s);

    const listRes = await s.app.request(`/api/teams/${s.team.id}/machines/server/accounts`, {
      method: 'GET',
      headers: ownerHeaders(),
    });
    expect(listRes.status).toBe(200);
    const body = (await listRes.json()) as { accounts: MachineAccountsCapabilities };
    expect(Object.keys(body.accounts).sort()).toEqual(['codex', 'copilot', 'xai']);
    for (const vendor of ['codex', 'xai', 'copilot'] as const) {
      const slot = body.accounts[vendor];
      expect(slot?.activeAccountId).toBe('system');
      expect(slot?.accounts).toHaveLength(1);
      expect(slot?.accounts[0]).toMatchObject({
        id: 'system',
        state: 'signed-out',
        paused: false,
      });
    }

    const claudeRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/server/accounts/claude/login`,
      {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({ label: 'Wrong Host' }),
      },
    );
    expect(claudeRes.status).toBe(400);
  });

  test('relays fake pi login on machineId=server (open-url -> enter-code -> completed), enforces owner-only 403, and cleans up cancelled fresh dirs', async () => {
    const writeAuthFile = await import('node:fs');
    const factory = async (paths: {
      authPath: string;
      modelsPath: string;
    }): Promise<FakePiAuth> => ({
      async status(providerId: string) {
        if (!existsSync(paths.authPath)) return { providerId, configured: false };
        const parsed = JSON.parse(readFileSync(paths.authPath, 'utf8')) as Record<string, unknown>;
        return parsed[providerId] !== undefined
          ? {
              providerId,
              configured: true,
              method: 'oauth',
              label: 'OAuth',
              subscription: true,
            }
          : { providerId, configured: false };
      },
      async login(providerId, method, interaction) {
        expect(method).toBe('oauth');
        interaction.onEvent({
          kind: 'device_code',
          verificationUri: 'https://auth.openai.example/codex/device',
          userCode: 'ABCD-1234',
        });
        const code = await interaction.prompt({
          kind: 'manual_code',
          message: 'Paste authorization code',
          ...(interaction.signal !== undefined ? { signal: interaction.signal } : {}),
        });
        writeAuthFile.mkdirSync(join(paths.authPath, '..'), { recursive: true, mode: 0o700 });
        writeAuthFile.writeFileSync(
          paths.authPath,
          JSON.stringify(
            {
              [providerId]: {
                type: 'oauth',
                access: `fake-oauth-access-${code}`,
                refresh: 'fake-oauth-refresh-word',
                expires: Date.now() + 3_600_000,
              },
            },
            null,
            2,
          ),
          { mode: 0o600 },
        );
        return {
          providerId,
          configured: true,
          method: 'oauth',
          label: 'plus@example.com',
          subscription: true,
        };
      },
      async logout(providerId: string) {
        if (!existsSync(paths.authPath)) return;
        const parsed = JSON.parse(readFileSync(paths.authPath, 'utf8')) as Record<string, unknown>;
        delete parsed[providerId];
        writeAuthFile.writeFileSync(paths.authPath, JSON.stringify(parsed, null, 2), {
          mode: 0o600,
        });
      },
    });

    const s = bootServer({
      authToken: OWNER_TOKEN,
      piProviderAuthFactory: factory,
    });
    servers.push(s);

    // Paired device cannot initiate server-host account login (403)
    s.db
      .insert(pairedDevice)
      .values({
        id: 'dev-s127',
        teamId: s.team.id,
        name: 'Tablet',
        tokenHash: 'hash-dev-s127',
        masked: 'tb',
        createdAt: 1,
      })
      .run();
    const deviceSession = issueBrowserSession(s.db, 'device', 'dev-s127');
    const forbiddenRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/server/accounts/codex/login`,
      {
        method: 'POST',
        headers: {
          cookie: `cairn_auth=${deviceSession.token}`,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ label: 'Blocked' }),
      },
    );
    expect(forbiddenRes.status).toBe(403);

    const sse = watchTeamEvents(s);
    try {
      const startRes = await s.app.request(
        `/api/teams/${s.team.id}/machines/server/accounts/codex/login`,
        {
          method: 'POST',
          headers: ownerHeaders(),
          body: JSON.stringify({ label: 'Coordinator ChatGPT' }),
        },
      );
      expect(startRes.status).toBe(202);
      const { loginId } = (await startRes.json()) as { loginId: string };
      expect(loginId).toBeTruthy();

      const enterCodeEv = await sse.next(
        (ev) =>
          ev.type === 'account_login' &&
          ev.machineId === 'server' &&
          ev.loginId === loginId &&
          ev.state === 'enter-code',
      );
      expect(enterCodeEv).toMatchObject({
        type: 'account_login',
        machineId: 'server',
        vendor: 'codex',
        loginId,
        state: 'enter-code',
        url: 'https://auth.openai.example/codex/device',
        userCode: 'ABCD-1234',
      });

      const pollRes = await s.app.request(
        `/api/teams/${s.team.id}/machines/server/accounts/logins/${loginId}`,
        { method: 'GET', headers: ownerHeaders() },
      );
      expect(pollRes.status).toBe(200);
      const polled = (await pollRes.json()) as AccountLoginPayload;
      expect(polled.state).toBe('enter-code');
      expect(polled.userCode).toBe('ABCD-1234');

      const codeRes = await s.app.request(
        `/api/teams/${s.team.id}/machines/server/accounts/logins/${loginId}/code`,
        {
          method: 'POST',
          headers: ownerHeaders(),
          body: JSON.stringify({ code: 'ok-code-77' }),
        },
      );
      expect(codeRes.status).toBe(200);

      const completedEv = await sse.next(
        (ev) =>
          ev.type === 'account_login' &&
          ev.machineId === 'server' &&
          ev.loginId === loginId &&
          ev.state === 'completed',
      );
      const accountId = String(completedEv.accountId ?? '');
      expect(accountId).toMatch(/^acct_/);

      const presenceEv = await sse.next(
        (ev) => ev.type === 'machine_presence' && ev.machineId === 'server',
      );
      expect(presenceEv).toMatchObject({
        type: 'machine_presence',
        machineId: 'server',
        online: true,
      });

      // Account now appears in GET /api/teams/:id/machines/server/accounts and is selected active when system was signed out
      const accountsRes = await s.app.request(`/api/teams/${s.team.id}/machines/server/accounts`, {
        method: 'GET',
        headers: ownerHeaders(),
      });
      expect(accountsRes.status).toBe(200);
      const { accounts } = (await accountsRes.json()) as {
        accounts: MachineAccountsCapabilities;
      };
      const codexSlot = accounts.codex;
      expect(codexSlot?.activeAccountId).toBe(accountId);
      const createdEntry = codexSlot?.accounts.find((a) => a.id === accountId);
      expect(createdEntry).toMatchObject({
        id: accountId,
        label: 'Coordinator ChatGPT',
        state: 'signed-in',
        paused: false,
      });

      // Coordinator routing, model sources, and syncCoordinatorPiAgentDir use the signed-in server account without a DB provider row
      const sources = getModelSources({ db: s.db, box: s.secretBox }, s.team.id).sources;
      const codexSource = sources.find(
        (src) => src.runtime === 'pi' && src.provider === 'openai-codex',
      );
      expect(codexSource?.runnable).toBe(true);
      expect((codexSource?.models.length ?? 0) > 0).toBe(true);

      const firstModelId = codexSource?.models[0]?.id ?? 'gpt-5.3-codex';
      s.db
        .insert(routingRule)
        .values({
          id: 'rule-coord-s127',
          teamId: s.team.id,
          use: 'coordinator',
          provider: 'openai-codex',
          modelId: firstModelId,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();

      setCoordinatorInServer(true);
      expect(defaultCoordinatorChoice(s.db, s.team.id)).toMatchObject({
        provider: 'openai-codex',
      });
      expect(coordinatorRoute(s.db, s.team.id)).toMatchObject({
        provider: 'openai-codex',
        modelId: firstModelId,
      });
      expect(coordinatorProviders({ db: s.db, box: s.secretBox }, s.team.id)).toMatchObject({
        router: { provider: 'openai-codex', modelId: firstModelId },
      });

      const piEnv = syncCoordinatorPiAgentDir({
        db: s.db,
        box: s.secretBox,
        dataDir: s.dataDir,
        teamId: s.team.id,
        allowedProviderIds: new Set(['openai-codex']),
      });
      const coordAuth = JSON.parse(
        readFileSync(join(piEnv.PI_CODING_AGENT_DIR!, 'auth.json'), 'utf8'),
      ) as Record<string, { type: string; access?: string }>;
      expect(coordAuth['openai-codex']).toMatchObject({
        type: 'oauth',
        access: 'fake-oauth-access-ok-code-77',
      });

      // Remote worker PiAgentCredential and taskRunnableSources NEVER receive the server's OAuth token
      const workerCred = buildPiAgentCredential({
        db: s.db,
        box: s.secretBox,
        teamId: s.team.id,
        allowedProviderIds: new Set(['openai-codex']),
      });
      expect(workerCred.auth['openai-codex']).toBeUndefined();
      const workerSources = taskRunnableSources({ db: s.db, box: s.secretBox }, s.team.id);
      expect(
        workerSources.some((src) => src.runtime === 'pi' && src.provider === 'openai-codex'),
      ).toBe(false);

      // Default @botiverse/oar createPiProviderAuth recognizes the stored server-accounts auth.json on reboot
      const rebooted = bootServer({ authToken: OWNER_TOKEN, dataDir: s.dataDir });
      servers.push(rebooted);
      const rebootListRes = await rebooted.app.request(
        `/api/teams/${rebooted.team.id}/machines/server/accounts`,
        { method: 'GET', headers: ownerHeaders() },
      );
      expect(rebootListRes.status).toBe(200);
      const rebootAccounts = (
        (await rebootListRes.json()) as { accounts: MachineAccountsCapabilities }
      ).accounts;
      expect(rebootAccounts.codex?.accounts.find((entry) => entry.id === accountId)?.state).toBe(
        'signed-in',
      );

      // Cancel on a second fresh login cleans up its fresh directory without adding an account
      const cancelStartRes = await s.app.request(
        `/api/teams/${s.team.id}/machines/server/accounts/xai/login`,
        {
          method: 'POST',
          headers: ownerHeaders(),
          body: JSON.stringify({ label: 'Cancelled xAI' }),
        },
      );
      expect(cancelStartRes.status).toBe(202);
      const { loginId: cancelLoginId } = (await cancelStartRes.json()) as { loginId: string };
      await sse.next(
        (ev) =>
          ev.type === 'account_login' && ev.loginId === cancelLoginId && ev.state === 'enter-code',
      );
      const cancelRes = await s.app.request(
        `/api/teams/${s.team.id}/machines/server/accounts/logins/${cancelLoginId}/cancel`,
        { method: 'POST', headers: ownerHeaders() },
      );
      expect(cancelRes.status).toBe(200);
      const xaiDir = join(s.dataDir, 'server-accounts', 'xai');
      if (existsSync(xaiDir)) {
        expect(readdirSync(xaiDir).filter((d) => d.startsWith('acct_'))).toEqual([]);
      }

      // Account management routes (patch, order, move-sessions, active, delete) work on machineId='server'
      const orderRes = await s.app.request(
        `/api/teams/${s.team.id}/machines/server/accounts/codex/order`,
        {
          method: 'PUT',
          headers: ownerHeaders(),
          body: JSON.stringify({ accountIds: [accountId, 'system'] }),
        },
      );
      expect(orderRes.status).toBe(200);

      const moveRes = await s.app.request(
        `/api/teams/${s.team.id}/machines/server/accounts/codex/move-sessions`,
        {
          method: 'POST',
          headers: ownerHeaders(),
          body: JSON.stringify({ sessionIds: ['sess-1'] }),
        },
      );
      expect(moveRes.status).toBe(200);

      const patchRes = await s.app.request(
        `/api/teams/${s.team.id}/machines/server/accounts/codex/${accountId}`,
        {
          method: 'PATCH',
          headers: ownerHeaders(),
          body: JSON.stringify({ label: 'Renamed Codex', paused: false }),
        },
      );
      expect(patchRes.status).toBe(200);

      const switchSystemRes = await s.app.request(
        `/api/teams/${s.team.id}/machines/server/accounts/codex/active`,
        {
          method: 'PUT',
          headers: ownerHeaders(),
          body: JSON.stringify({ accountId: 'system' }),
        },
      );
      expect(switchSystemRes.status).toBe(200);

      const delRes = await s.app.request(
        `/api/teams/${s.team.id}/machines/server/accounts/codex/${accountId}`,
        {
          method: 'DELETE',
          headers: ownerHeaders(),
        },
      );
      expect(delRes.status).toBe(200);
    } finally {
      sse.close();
    }
  });
});
