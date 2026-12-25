import { RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { machine, session } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { bootServer, req, runnerConfirmingAccountChanges } from './helpers.js';

describe('s119 runner accounts server routes & presence', () => {
  it('stores capabilities.accounts on presence, switches active account, lists running sessions, and updates team policy', async () => {
    const srv = bootServer();
    try {
      const teamId = srv.team.id;
      const machineId = newRecordId();
      srv.db
        .insert(machine)
        .values({
          id: machineId,
          teamId,
          name: 'tw-dev-test',
          online: true,
          kind: 'remote',
          lastSeenAt: nowMs(),
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
            accounts: {
              codex: {
                activeAccountId: 'personal',
                accounts: [
                  { id: 'personal', label: 'Personal', state: 'signed-in', paused: false },
                  { id: 'work', label: 'Work', state: 'signed-in', paused: false },
                ],
              },
            },
          },
        })
        .run();

      const { frames: sentFrames } = runnerConfirmingAccountChanges(srv, machineId);

      const runningSessionId = newRecordId();
      srv.db
        .insert(session)
        .values({
          id: runningSessionId,
          teamId,
          kind: 'worker',
          runtime: 'codex',
          status: 'active',
          machineId,
          runEpoch: 1,
          epochCursors: {},
          createdAt: nowMs(),
          updatedAt: nowMs(),
        })
        .run();

      // Switch active account
      const activeRes = await req(
        srv.app,
        'PUT',
        `/api/teams/${teamId}/machines/${machineId}/accounts/codex/active`,
        { accountId: 'work' },
      );
      expect(activeRes.status).toBe(200);
      const activeBody = (await activeRes.json()) as {
        ok: boolean;
        runningSessions: Array<{ sessionId: string; busy: boolean; movable: boolean }>;
      };
      expect(activeBody.ok).toBe(true);
      expect(activeBody.runningSessions).toHaveLength(1);
      expect(activeBody.runningSessions[0]).toMatchObject({
        sessionId: runningSessionId,
        busy: true,
        movable: true,
      });
      expect(sentFrames).toContainEqual(
        expect.objectContaining({
          type: 'machine.account.set_active',
          vendor: 'codex',
          accountId: 'work',
        }),
      );

      // Patch account label & paused
      const patchRes = await req(
        srv.app,
        'PATCH',
        `/api/teams/${teamId}/machines/${machineId}/accounts/codex/work`,
        { label: 'Work Renamed', paused: true },
      );
      expect(patchRes.status).toBe(200);
      expect(sentFrames).toContainEqual(
        expect.objectContaining({
          type: 'machine.account.patch',
          vendor: 'codex',
          accountId: 'work',
          label: 'Work Renamed',
          paused: true,
        }),
      );

      // Reorder
      const orderRes = await req(
        srv.app,
        'PUT',
        `/api/teams/${teamId}/machines/${machineId}/accounts/codex/order`,
        { accountIds: ['work', 'personal'] },
      );
      expect(orderRes.status).toBe(200);

      // Delete account
      const delWorkRes = await req(
        srv.app,
        'DELETE',
        `/api/teams/${teamId}/machines/${machineId}/accounts/codex/work`,
      );
      expect(delWorkRes.status).toBe(200);

      // Update team accountSwitchRunningSessions setting
      const patchTeamRes = await req(srv.app, 'PATCH', `/api/teams/${teamId}`, {
        accountSwitchRunningSessions: 'restart',
      });
      expect(patchTeamRes.status).toBe(200);
      const teamBody = (await patchTeamRes.json()) as { accountSwitchRunningSessions: string };
      expect(teamBody.accountSwitchRunningSessions).toBe('restart');
    } finally {
      srv.dispose();
    }
  });

  it('rejects switching to signed-out, expired, unknown, or paused accounts with 409 and sends no runner command', async () => {
    const srv = bootServer();
    try {
      const teamId = srv.team.id;
      const machineId = newRecordId();
      srv.db
        .insert(machine)
        .values({
          id: machineId,
          teamId,
          name: 'tw-dev-unhealthy',
          online: true,
          kind: 'remote',
          lastSeenAt: nowMs(),
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
            accounts: {
              antigravity: {
                activeAccountId: 'healthy',
                accounts: [
                  { id: 'healthy', label: 'Healthy', state: 'signed-in', paused: false },
                  { id: 'out', label: 'Signed Out', state: 'signed-out', paused: false },
                  { id: 'exp', label: 'Expired', state: 'expired', paused: false },
                  {
                    id: 'unk',
                    label: 'Unverified',
                    state: 'unknown',
                    paused: false,
                    detail: 'Verify your account to continue',
                  } as never,
                  { id: 'pau', label: 'Paused', state: 'signed-in', paused: true },
                ],
              },
            },
          },
        })
        .run();

      const { frames: sentFrames } = runnerConfirmingAccountChanges(srv, machineId);

      for (const [accountId, expectedText] of [
        ['out', 'signed out'],
        ['exp', 'expired'],
        ['unk', 'Verify your account to continue'],
        ['pau', 'paused'],
      ] as const) {
        const res = await req(
          srv.app,
          'PUT',
          `/api/teams/${teamId}/machines/${machineId}/accounts/antigravity/active`,
          { accountId },
        );
        expect(res.status).toBe(409);
        const body = (await res.json()) as { error?: string };
        expect(body.error?.toLowerCase()).toContain(expectedText.toLowerCase());
      }

      expect(sentFrames.some((frame) => frame.type === 'machine.account.set_active')).toBe(false);
    } finally {
      srv.dispose();
    }
  });
});
