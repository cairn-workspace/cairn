import { machineEnrollResponseSchema, parseStoredCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { machine } from '../src/db/schema.js';
import { bootServer, createTestApiKey, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

async function enrollRunnerWithAccounts() {
  const s = bootServer();
  servers.push(s);
  const apiKey = createTestApiKey(s, {
    teamId: s.team.id,
    name: 'switch-guard-enroll',
    gitAccess: false,
    mcpAccess: false,
    machineAccess: true,
    toolGrants: { read: [], write: [] },
  }).plaintext;
  const enrollRes = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(
      readyMachine({
        teamId: s.team.id,
        name: 'mac-pro',
        cliVersion: '0.1.0',
        capabilities: {
          accounts: {
            antigravity: {
              activeAccountId: 'acct_healthy',
              accounts: [
                {
                  id: 'acct_healthy',
                  label: 'healthy@example.com',
                  state: 'signed-in',
                  paused: false,
                },
                { id: 'acct_unknown', label: 'acct_abc123', state: 'unknown', paused: false },
                { id: 'acct_out', label: 'out@example.com', state: 'signed-out', paused: false },
                { id: 'acct_exp', label: 'exp@example.com', state: 'expired', paused: false },
                {
                  id: 'acct_paused',
                  label: 'paused@example.com',
                  state: 'signed-in',
                  paused: true,
                },
              ],
            },
          },
        },
      }),
    ),
  });
  expect(enrollRes.status).toBe(200);
  const enrolled = machineEnrollResponseSchema.parse(await enrollRes.json());
  return { s, machineId: enrolled.machineId };
}

describe('setMachineVendorActiveAccount rejects unusable target accounts (#7138)', () => {
  for (const tc of [
    { id: 'acct_unknown', expected: /not verified|verify/i },
    { id: 'acct_out', expected: /signed out/i },
    { id: 'acct_exp', expected: /expired/i },
    { id: 'acct_paused', expected: /paused/i },
  ]) {
    test(`rejects switching to ${tc.id} with 409 and actionable message without mutating activeAccountId`, async () => {
      const { s, machineId } = await enrollRunnerWithAccounts();
      const res = await req(
        s.app,
        'PUT',
        `/api/teams/${s.team.id}/machines/${machineId}/accounts/antigravity/active`,
        { accountId: tc.id },
      );

      expect(res.status).toBe(409);
      const body = (await res.json()) as { error?: string };
      expect(body.error ?? '').toMatch(tc.expected);

      const stored = parseStoredCapabilities(
        s.db.select().from(machine).where(eq(machine.id, machineId)).get()?.capabilities,
      );
      expect(stored?.accounts?.antigravity?.activeAccountId).toBe('acct_healthy');
    });
  }
});
