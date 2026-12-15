import type { MachineCapabilities } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { machine } from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

const NOW = Date.UTC(2026, 11, 15, 9, 0, 0);

const RUNTIMES = [
  {
    vendor: 'antigravity',
    runtime: 'antigravity',
    email: 'agy@example.com',
    plan: 'Google AI Pro',
  },
  { vendor: 'claude', runtime: 'claude-code', email: 'claude@example.com', plan: 'Max 5x' },
  { vendor: 'codex', runtime: 'codex', email: 'codex@example.com', plan: 'Plus' },
  { vendor: 'devin', runtime: 'devin', email: 'devin@example.com', plan: 'Teams' },
] as const;

function makeCaps(withUsage: boolean): MachineCapabilities {
  const accounts: NonNullable<MachineCapabilities['accounts']> = {};
  for (const r of RUNTIMES) {
    accounts[r.vendor] = {
      activeAccountId: `acct_${r.vendor}`,
      scope: r.vendor === 'antigravity' ? 'single_account' : 'multi_account',
      accounts: [
        {
          id: `acct_${r.vendor}`,
          label: r.vendor,
          identity: r.email,
          plan: r.plan,
          state: 'signed-in',
          paused: false,
          ...(withUsage
            ? {
                usage: {
                  windows: [
                    {
                      name: 'five_hour',
                      id: 'five_hour',
                      durationMs: 18_000_000,
                      scope: { kind: 'account' },
                      usedPercent: 30,
                      resetsAt: new Date(NOW + 3_600_000).toISOString(),
                    },
                  ],
                  updatedAt: NOW,
                },
              }
            : {}),
        },
      ],
    };
  }
  return {
    mcpServers: [],
    skills: [],
    antigravity: {
      installed: true,
      version: '1.5.30',
      authenticated: true,
      source: 'local',
      models: [],
    },
    devin: { installed: true, version: '3000.17.16' },
    accounts,
  };
}

describe('subscription quota & model-sources account truth across all subscription runtimes', () => {
  for (const withUsage of [true, false]) {
    test(`surfaces email, plan, and honest quota state when usage is ${withUsage ? 'populated' : 'unreadable'}`, async () => {
      const s = bootServer();
      s.db
        .insert(machine)
        .values({
          id: `mach_${withUsage ? 'pop' : 'unavail'}`,
          teamId: s.team.id,
          name: 'test-runner',
          kind: 'local',
          tokenHash: `hash_${withUsage ? 'pop' : 'unavail'}`,
          lastSeenAt: NOW,
          capabilities: makeCaps(withUsage),
        })
        .run();

      for (const r of RUNTIMES) {
        const res = await req(
          s.app,
          'GET',
          `/api/teams/${s.team.id}/subscription-quota/subscription/${r.runtime}`,
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          quotaStatus?: string;
          account?: { email?: string; plan?: string };
          windows: Array<{ utilization: number }>;
        };
        expect(body.account?.email).toBe(r.email);
        expect(body.account?.plan).toBe(r.plan);
        if (withUsage) {
          expect(body.quotaStatus).toBe('available');
          expect(body.windows).toHaveLength(1);
          expect(body.windows[0]?.utilization).toBeCloseTo(0.3, 4);
        } else {
          expect(body.quotaStatus).toBe('unavailable');
          expect(body.windows).toHaveLength(0);
        }
      }

      const msRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/model-sources`);
      expect(msRes.status).toBe(200);
      const ms = (await msRes.json()) as {
        sources: Array<{ runtime: string; account?: { email?: string; plan?: string } }>;
      };
      for (const r of RUNTIMES) {
        const match = ms.sources.find((src) => src.runtime === r.runtime);
        expect(match?.account?.email).toBe(r.email);
        expect(match?.account?.plan).toBe(r.plan);
      }
    });
  }

  test('returns 404 when no machine reports the requested subscription runtime', async () => {
    const s = bootServer();
    const res = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/subscription-quota/subscription/antigravity`,
    );
    expect(res.status).toBe(404);
  });
});
