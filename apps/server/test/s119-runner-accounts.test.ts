import { describe, expect, it } from 'vitest';
import { machine, session } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { bootServer, req } from './helpers.js';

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
            accounts: {
              codex: {
                activeAccountId: 'system',
                accounts: [
                  { id: 'system', label: '系统默认', state: 'signed-in', paused: false },
                  { id: 'work', label: 'Work', state: 'signed-in', paused: false },
                ],
              },
            },
          },
        })
        .run();

      const sentFrames: unknown[] = [];
      const origSend = srv.machineHub.sendToMachine.bind(srv.machineHub);
      const origConnected = srv.machineHub.isConnected.bind(srv.machineHub);
      srv.machineHub.isConnected = (id: string) => (id === machineId ? true : origConnected(id));
      srv.machineHub.sendToMachine = (id: string, frame: unknown) => {
        if (id === machineId) {
          sentFrames.push(frame);
          return true;
        }
        return origSend(id, frame as never);
      };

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
      expect(sentFrames).toContainEqual({
        type: 'machine.account.set_active',
        vendor: 'codex',
        accountId: 'work',
      });

      // Patch account label & paused
      const patchRes = await req(
        srv.app,
        'PATCH',
        `/api/teams/${teamId}/machines/${machineId}/accounts/codex/work`,
        { label: 'Work Renamed', paused: true },
      );
      expect(patchRes.status).toBe(200);
      expect(sentFrames).toContainEqual({
        type: 'machine.account.patch',
        vendor: 'codex',
        accountId: 'work',
        label: 'Work Renamed',
        paused: true,
      });

      // Reorder
      const orderRes = await req(
        srv.app,
        'PUT',
        `/api/teams/${teamId}/machines/${machineId}/accounts/codex/order`,
        { accountIds: ['work', 'system'] },
      );
      expect(orderRes.status).toBe(200);

      // Refuse deleting system account
      const delSystemRes = await req(
        srv.app,
        'DELETE',
        `/api/teams/${teamId}/machines/${machineId}/accounts/codex/system`,
      );
      expect(delSystemRes.status).toBe(400);

      // Delete non-system account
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
});
