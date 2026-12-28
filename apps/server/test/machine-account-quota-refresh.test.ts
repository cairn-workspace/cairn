import { type MachineStreamEvent, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { machine } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { acceptRunnerAccountChange } from '../src/services/machines/runner-account-changes.js';
import { bootServer, req } from './helpers.js';

function seedAntigravityMachine(srv: ReturnType<typeof bootServer>) {
  const teamId = srv.team.id;
  const machineId = newRecordId();
  const initialCapabilities = {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
    accounts: {
      antigravity: {
        activeAccountId: 'acct-a',
        accounts: [
          {
            id: 'acct-a',
            label: 'Alpha',
            state: 'signed-in' as const,
            paused: false,
            usage: {
              windows: [{ id: 'gemini-5h', name: 'Primary', usedPercent: 42 }],
              updatedAt: 1_700_000_000_000,
            },
          },
          {
            id: 'acct-b',
            label: 'Beta',
            state: 'signed-in' as const,
            paused: false,
            usage: {
              windows: [{ id: 'gemini-5h', name: 'Primary', usedPercent: 10 }],
              updatedAt: 1_700_000_000_000,
            },
          },
        ],
      },
    },
  };
  srv.db
    .insert(machine)
    .values({
      id: machineId,
      teamId,
      name: 'ag-quota-host',
      online: true,
      kind: 'remote',
      lastSeenAt: nowMs(),
      capabilities: initialCapabilities,
    })
    .run();
  return { teamId, machineId, initialCapabilities };
}

describe('per-account quota refresh endpoint', () => {
  it('dispatches machine.account.refresh_quota for the targeted account and deduplicates concurrent requests', async () => {
    const srv = bootServer();
    try {
      const { teamId, machineId, initialCapabilities } = seedAntigravityMachine(srv);
      const sentFrames: MachineStreamEvent[] = [];
      let pendingRequestId: string | undefined;
      const release = srv.machineHub.subscribeMachine(teamId, machineId, (frame) => {
        sentFrames.push(frame);
        if (frame.type === 'machine.account.refresh_quota' && typeof frame.requestId === 'string') {
          pendingRequestId = frame.requestId;
        }
      });

      const url = `/api/teams/${teamId}/machines/${machineId}/accounts/antigravity/acct-a/quota/refresh`;
      const p1 = req(srv.app, 'POST', url, {});
      const p2 = req(srv.app, 'POST', url, {});

      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sentFrames.filter((f) => f.type === 'machine.account.refresh_quota')).toHaveLength(1);
      expect(pendingRequestId).toBeTruthy();

      const updatedCaps = {
        ...initialCapabilities,
        accounts: {
          antigravity: {
            activeAccountId: 'acct-a',
            accounts: [
              {
                id: 'acct-a',
                label: 'Alpha',
                state: 'signed-in' as const,
                paused: false,
                usage: {
                  windows: [{ id: 'gemini-5h', name: 'Primary', usedPercent: 68 }],
                  updatedAt: 1_700_000_050_000,
                },
              },
              initialCapabilities.accounts.antigravity.accounts[1]!,
            ],
          },
        },
      };
      srv.db
        .update(machine)
        .set({ capabilities: updatedCaps })
        .where(eq(machine.id, machineId))
        .run();

      acceptRunnerAccountChange(srv.machineHub, machineId, pendingRequestId!, {
        connectionId: srv.machineHub.connectionId(machineId) ?? '',
        result: { status: 'done' },
      });

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      const b1 = (await r1.json()) as {
        ok: boolean;
        retainedCache: boolean;
        usage?: { windows: { usedPercent: number }[] };
      };
      const b2 = (await r2.json()) as {
        ok: boolean;
        retainedCache: boolean;
        usage?: { windows: { usedPercent: number }[] };
      };
      expect(b1.ok).toBe(true);
      expect(b1.retainedCache).toBe(false);
      expect(b1.usage?.windows[0]?.usedPercent).toBe(68);
      expect(b2.usage?.windows[0]?.usedPercent).toBe(68);
      release();
    } finally {
      srv.dispose();
    }
  });

  it('returns retained cached usage and errorCode when daemon refuses with quota-rate-limited or quota-timeout', async () => {
    const srv = bootServer();
    try {
      const { teamId, machineId } = seedAntigravityMachine(srv);
      const release = srv.machineHub.subscribeMachine(teamId, machineId, (frame) => {
        if (frame.type === 'machine.account.refresh_quota' && typeof frame.requestId === 'string') {
          const requestId = frame.requestId;
          queueMicrotask(() => {
            acceptRunnerAccountChange(srv.machineHub, machineId, requestId, {
              connectionId: srv.machineHub.connectionId(machineId) ?? '',
              result: {
                status: 'refused',
                refusal: 'quota-rate-limited',
                detail: '429 Too Many Requests',
              },
            });
          });
        }
      });

      const res = await req(
        srv.app,
        'POST',
        `/api/teams/${teamId}/machines/${machineId}/accounts/antigravity/acct-a/quota/refresh`,
        {},
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        retainedCache: boolean;
        errorCode?: string;
        detail?: string;
        usage?: { windows: { usedPercent: number }[] };
      };
      expect(body.ok).toBe(false);
      expect(body.retainedCache).toBe(true);
      expect(body.errorCode).toBe('rate_limited');
      expect(body.usage?.windows[0]?.usedPercent).toBe(42);
      release();
    } finally {
      srv.dispose();
    }
  });
});
