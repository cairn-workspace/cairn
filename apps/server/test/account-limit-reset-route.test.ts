import { ACCOUNT_CHANGE_ERRORS } from '@cairn/shared';
import { afterEach, expect, test } from 'vitest';
import { acceptRunnerAccountChange } from '../src/machines/runner-account-changes.js';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-limit-reset';
const ownerHeaders = { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

test('POST limit-reset returns 503 when computer is offline and 400 without idempotencyKey', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  const offlineId = insertMachine(s, {
    name: 'offline-mac',
    capabilities: { runnerProtocolVersion: 8, mcpServers: [], skills: [] },
  });

  const badRes = await s.app.request(
    `/api/teams/${s.team.id}/machines/${offlineId}/accounts/codex/acct-1/limit-reset`,
    { method: 'POST', headers: ownerHeaders, body: JSON.stringify({}) },
  );
  expect(badRes.status).toBe(400);

  const offlineRes = await s.app.request(
    `/api/teams/${s.team.id}/machines/${offlineId}/accounts/codex/acct-1/limit-reset`,
    { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ idempotencyKey: 'idem-1' }) },
  );
  expect(offlineRes.status).toBe(503);
  const body = (await offlineRes.json()) as { error?: string };
  expect(typeof body.error).toBe('string');
  expect((body.error ?? '').length).toBeGreaterThan(0);
});

test('POST limit-reset confirms redemption, deduplicates same idempotencyKey, and maps 409 refusals', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, {
    name: 'online-mac',
    capabilities: { runnerProtocolVersion: 8, mcpServers: [], skills: [] },
  });

  const seen: Array<{
    type: string;
    idempotencyKey?: string;
    resetId?: string;
    requestId?: string;
  }> = [];
  let replyMode: 'done' | 'no-reset' | 'consent-required' = 'done';
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
      if (frame.type !== 'machine.account.redeem_limit_reset') return;
      seen.push({
        type: frame.type,
        idempotencyKey: frame.idempotencyKey,
        resetId: frame.resetId,
        requestId: frame.requestId,
      });
      if (!frame.requestId) return;
      if (replyMode === 'done') {
        acceptRunnerAccountChange(s.machineHub, machineId, frame.requestId, {
          connectionId: s.machineHub.connectionId(machineId) ?? '',
          result: { status: 'done' },
        });
      } else if (replyMode === 'no-reset') {
        acceptRunnerAccountChange(s.machineHub, machineId, frame.requestId, {
          connectionId: s.machineHub.connectionId(machineId) ?? '',
          result: {
            status: 'refused',
            refusal: 'no-reset',
            detail: 'No limit resets are available for this account.',
          },
        });
      } else {
        acceptRunnerAccountChange(s.machineHub, machineId, frame.requestId, {
          connectionId: s.machineHub.connectionId(machineId) ?? '',
          result: {
            status: 'refused',
            refusal: 'consent-required',
            detail: 'This reset requires fiveHourLimitConsent because the 5-hour limit is reached.',
          },
        });
      }
    }),
  );

  const ok1 = await s.app.request(
    `/api/teams/${s.team.id}/machines/${machineId}/accounts/codex/acct-1/limit-reset`,
    {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ idempotencyKey: 'idem-same', resetId: 'reset-1' }),
    },
  );
  expect(ok1.status).toBe(200);
  expect(await ok1.json()).toEqual({ ok: true });

  const ok2 = await s.app.request(
    `/api/teams/${s.team.id}/machines/${machineId}/accounts/codex/acct-1/limit-reset`,
    {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ idempotencyKey: 'idem-same', resetId: 'reset-1' }),
    },
  );
  expect(ok2.status).toBe(200);
  expect(seen).toHaveLength(1);

  replyMode = 'no-reset';
  const noReset = await s.app.request(
    `/api/teams/${s.team.id}/machines/${machineId}/accounts/codex/acct-1/limit-reset`,
    {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ idempotencyKey: 'idem-empty' }),
    },
  );
  expect(noReset.status).toBe(409);

  replyMode = 'consent-required';
  const consent = await s.app.request(
    `/api/teams/${s.team.id}/machines/${machineId}/accounts/claude/acct-1/limit-reset`,
    {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ idempotencyKey: 'idem-consent', resetId: 'weekly' }),
    },
  );
  expect(consent.status).toBe(409);
  const consentBody = (await consent.json()) as { error?: string };
  expect(consentBody.error).toMatch(/fiveHourLimitConsent/i);
});

test('POST limit-reset coalesces concurrent in-flight requests, retries after refusal, forwards resetId, and maps all 409 error codes', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, {
    name: 'concurrent-mac',
    capabilities: { runnerProtocolVersion: 8, mcpServers: [], skills: [] },
  });
  const outdatedId = insertMachine(s, {
    name: 'old-mac',
    capabilities: { runnerProtocolVersion: 1, mcpServers: [], skills: [] },
  });

  const outdatedRes = await s.app.request(
    `/api/teams/${s.team.id}/machines/${outdatedId}/accounts/codex/acct-1/limit-reset`,
    { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ idempotencyKey: 'idem-old' }) },
  );
  expect(outdatedRes.status).toBe(409);
  expect(await outdatedRes.json()).toMatchObject({ reason: ACCOUNT_CHANGE_ERRORS.runnerOutdated });

  const frames: Array<{ requestId: string; resetId?: string; idempotencyKey?: string }> = [];
  let pendingReply: (() => void) | undefined;
  let signalFirstFrame: (() => void) | undefined;
  const firstFrameSeen = new Promise<void>((resolve) => {
    signalFirstFrame = resolve;
  });
  let mode: 'hold-then-done' | 'no-reset' | 'consent-required' | 'not-applied' | 'done' =
    'hold-then-done';

  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
      if (frame.type !== 'machine.account.redeem_limit_reset' || !frame.requestId) return;
      const reqId = frame.requestId;
      frames.push({
        requestId: reqId,
        ...(frame.resetId !== undefined ? { resetId: frame.resetId } : {}),
        ...(frame.idempotencyKey !== undefined ? { idempotencyKey: frame.idempotencyKey } : {}),
      });
      const connId = s.machineHub.connectionId(machineId) ?? '';
      if (mode === 'hold-then-done') {
        pendingReply = () => {
          acceptRunnerAccountChange(s.machineHub, machineId, reqId, {
            connectionId: connId,
            result: { status: 'done' },
          });
        };
        signalFirstFrame?.();
        return;
      }
      if (mode === 'done') {
        acceptRunnerAccountChange(s.machineHub, machineId, reqId, {
          connectionId: connId,
          result: { status: 'done' },
        });
        return;
      }
      acceptRunnerAccountChange(s.machineHub, machineId, reqId, {
        connectionId: connId,
        result: { status: 'refused', refusal: mode, detail: `refused:${mode}` },
      });
    }),
  );

  const p1 = s.app.request(
    `/api/teams/${s.team.id}/machines/${machineId}/accounts/codex/acct-1/limit-reset`,
    {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ idempotencyKey: 'idem-inflight', resetId: 'r-42' }),
    },
  );
  const p2 = s.app.request(
    `/api/teams/${s.team.id}/machines/${machineId}/accounts/codex/acct-1/limit-reset`,
    {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ idempotencyKey: 'idem-inflight', resetId: 'r-42' }),
    },
  );
  await firstFrameSeen;
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(frames).toHaveLength(1);
  expect(frames[0]?.resetId).toBe('r-42');
  pendingReply?.();
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1.status).toBe(200);
  expect(r2.status).toBe(200);

  mode = 'no-reset';
  const resNoReset = await s.app.request(
    `/api/teams/${s.team.id}/machines/${machineId}/accounts/codex/acct-1/limit-reset`,
    { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ idempotencyKey: 'idem-nr' }) },
  );
  expect(resNoReset.status).toBe(409);
  expect(await resNoReset.json()).toMatchObject({ reason: ACCOUNT_CHANGE_ERRORS.noReset });
  expect(frames[1]?.resetId).toBeUndefined();

  mode = 'consent-required';
  const resConsent = await s.app.request(
    `/api/teams/${s.team.id}/machines/${machineId}/accounts/codex/acct-1/limit-reset`,
    { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ idempotencyKey: 'idem-cr' }) },
  );
  expect(resConsent.status).toBe(409);
  expect(await resConsent.json()).toMatchObject({ reason: ACCOUNT_CHANGE_ERRORS.consentRequired });

  mode = 'not-applied';
  const resNotApplied = await s.app.request(
    `/api/teams/${s.team.id}/machines/${machineId}/accounts/codex/acct-1/limit-reset`,
    {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ idempotencyKey: 'idem-retry' }),
    },
  );
  expect(resNotApplied.status).toBe(409);
  expect(await resNotApplied.json()).toMatchObject({ reason: ACCOUNT_CHANGE_ERRORS.notApplied });

  mode = 'done';
  const resRetry = await s.app.request(
    `/api/teams/${s.team.id}/machines/${machineId}/accounts/codex/acct-1/limit-reset`,
    {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ idempotencyKey: 'idem-retry' }),
    },
  );
  expect(resRetry.status).toBe(200);
  expect(await resRetry.json()).toEqual({ ok: true });
});
