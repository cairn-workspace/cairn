import { computeMachineHarnessDrift, type MachineCapabilities } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { machine, team } from '../src/db/schema.js';
import {
  getTeamDesiredHarnessVersions,
  setTeamDesiredHarnessVersions,
} from '../src/services/desired-harness-versions.js';
import { machineEligibility } from '../src/services/dispatch-eligibility.js';
import { toMachineRecord } from '../src/services/machines.js';
import { bootServer } from './helpers.js';

const PAGE = { 'sec-fetch-site': 'same-origin' } as const;
const GOOD_SHA = 'a'.repeat(64);
const BAD_SHA = 'b'.repeat(64);

function makeCaps(overrides: Partial<MachineCapabilities> = {}): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    antigravity: { installed: true, version: '1.5.29', authenticated: true },
    runtimes: [
      {
        runtime: 'antigravity',
        installState: 'available',
        version: '1.5.29',
        verifiedVersion: '1.5.29',
        binSha256: BAD_SHA,
        installable: true,
        authState: 'logged_in',
        probedAt: Date.now(),
      },
      {
        runtime: 'claude',
        installState: 'available',
        version: '2.1.0',
        verifiedVersion: '2.1.0',
        binSha256: GOOD_SHA,
        installable: true,
        authState: 'logged_in',
        probedAt: Date.now(),
      },
    ],
    ...overrides,
  };
}

describe('s195: server desired harness versions, drift detection, and dispatch gating', () => {
  test('persists desired harness versions and computes per-machine drift', () => {
    const db = openMemoryDb();
    db.insert(team).values({ id: 't1', name: 'Personal', createdAt: Date.now() }).run();

    expect(getTeamDesiredHarnessVersions(db, 't1')).toEqual({});

    const saved = setTeamDesiredHarnessVersions(db, 't1', {
      antigravity: { version: '1.5.30', checksum: GOOD_SHA },
      claude: { version: '2.1.0', checksum: GOOD_SHA },
      devin: { version: '0.9.0' },
    });
    expect(saved.antigravity?.version).toBe('1.5.30');
    expect(getTeamDesiredHarnessVersions(db, 't1').antigravity?.checksum).toBe(GOOD_SHA);

    const caps = makeCaps();
    const drift = computeMachineHarnessDrift({ capabilities: caps }, saved);
    expect(drift.find((d) => d.runtime === 'antigravity')?.status).toBe('version_mismatch');
    expect(drift.find((d) => d.runtime === 'claude')?.status).toBe('matched');
    expect(drift.find((d) => d.runtime === 'devin')?.status).toBe('missing');

    db.insert(machine)
      .values({
        id: 'm1',
        teamId: 't1',
        name: 'MacBook',
        online: true,
        kind: 'remote',
        capabilities: caps,
      })
      .run();
    const row = db.select().from(machine).all()[0]!;
    const rec = toMachineRecord(row, 0, saved);
    expect(rec.harnessDrift?.find((d) => d.runtime === 'antigravity')?.status).toBe(
      'version_mismatch',
    );
    expect(rec.harnessDrift?.find((d) => d.runtime === 'antigravity')?.desiredUpdatedAt).toBe(
      saved.antigravity?.updatedAt,
    );
  });

  test('blocks dispatch to drifted harness on a machine and unblocks after repair', () => {
    const desired = {
      antigravity: { version: '1.5.30', checksum: GOOD_SHA },
    };
    const driftedCaps = makeCaps();
    const blocked = machineEligibility({
      machine: {
        id: 'm1',
        name: 'MacBook',
        claudeCodeReport: null,
        capabilities: driftedCaps,
      },
      agent: { machineId: null, requiredCapabilities: null },
      model: { provider: 'antigravity', modelId: 'gemini-3-pro' },
      catalog: [],
      localProject: false,
      claudeRateBlocked: false,
      claudeSubscriptionMissing: false,
      devinSubscriptionMissing: false,
      antigravitySubscriptionMissing: false,
      antigravityHostLogin: true,
      desiredHarnessVersions: desired,
    });
    expect(blocked).toMatchObject({
      kind: 'harness-drift',
      runtime: 'antigravity',
      desiredVersion: '1.5.30',
      reportedVersion: '1.5.29',
      status: 'version_mismatch',
    });

    const badChecksumCaps = makeCaps({
      runtimes: [
        {
          runtime: 'antigravity',
          installState: 'available',
          version: '1.5.30',
          verifiedVersion: '1.5.30',
          binSha256: BAD_SHA,
          installable: true,
          authState: 'logged_in',
          probedAt: Date.now(),
        },
      ],
    });
    const blockedBySum = machineEligibility({
      machine: {
        id: 'm1',
        name: 'MacBook',
        claudeCodeReport: null,
        capabilities: badChecksumCaps,
      },
      agent: { machineId: null, requiredCapabilities: null },
      model: { provider: 'antigravity', modelId: 'gemini-3-pro' },
      catalog: [],
      localProject: false,
      claudeRateBlocked: false,
      claudeSubscriptionMissing: false,
      devinSubscriptionMissing: false,
      antigravitySubscriptionMissing: false,
      antigravityHostLogin: true,
      desiredHarnessVersions: desired,
    });
    expect(blockedBySum).toMatchObject({
      kind: 'harness-drift',
      status: 'checksum_mismatch',
    });

    const repairedCaps = makeCaps({
      runtimes: [
        {
          runtime: 'antigravity',
          installState: 'available',
          version: '1.5.30',
          verifiedVersion: '1.5.30',
          binSha256: GOOD_SHA,
          installable: true,
          authState: 'logged_in',
          probedAt: Date.now(),
        },
      ],
    });
    const allowed = machineEligibility({
      machine: {
        id: 'm1',
        name: 'MacBook',
        claudeCodeReport: null,
        capabilities: repairedCaps,
      },
      agent: { machineId: null, requiredCapabilities: null },
      model: { provider: 'antigravity', modelId: 'gemini-3-pro' },
      catalog: [],
      localProject: false,
      claudeRateBlocked: false,
      claudeSubscriptionMissing: false,
      devinSubscriptionMissing: false,
      antigravitySubscriptionMissing: false,
      antigravityHostLogin: true,
      desiredHarnessVersions: desired,
    });
    expect(allowed).toBeNull();
  });

  test('exposes GET/PUT /api/teams/:id/harness-versions and POST /machines/:id/align', async () => {
    const s = await bootServer();
    const get0 = await s.app.request(`/api/teams/${s.team.id}/harness-versions`);
    expect(get0.status).toBe(200);
    expect(await get0.json()).toEqual({ desiredHarnessVersions: {} });

    const put = await s.app.request(`/api/teams/${s.team.id}/harness-versions`, {
      method: 'PUT',
      headers: { ...PAGE, 'content-type': 'application/json' },
      body: JSON.stringify({
        antigravity: { version: '1.5.30', checksum: GOOD_SHA },
      }),
    });
    expect(put.status).toBe(200);
    const putJson = (await put.json()) as {
      desiredHarnessVersions: Record<string, { version: string; checksum?: string }>;
    };
    expect(putJson.desiredHarnessVersions.antigravity?.version).toBe('1.5.30');

    const get1 = await s.app.request(`/api/teams/${s.team.id}/harness-versions`);
    expect(get1.status).toBe(200);
    const get1Json = (await get1.json()) as {
      desiredHarnessVersions: Record<string, { version: string; checksum?: string }>;
    };
    expect(get1Json.desiredHarnessVersions.antigravity?.checksum).toBe(GOOD_SHA);

    const received: unknown[] = [];
    s.ctx.db
      .insert(machine)
      .values({
        id: 'm-align',
        teamId: s.team.id,
        name: 'Mac mini',
        online: true,
        kind: 'remote',
        capabilities: makeCaps(),
      })
      .run();
    const unsub = s.ctx.machineHub.subscribeMachine(s.team.id, 'm-align', (ev) => {
      received.push(ev);
    });
    try {
      const alignRes = await s.app.request(`/api/teams/${s.team.id}/machines/m-align/align`, {
        method: 'POST',
        headers: PAGE,
      });
      expect(alignRes.status).toBe(200);
      expect(received.some((ev) => (ev as { type?: string }).type === 'runtime.reconcile')).toBe(
        true,
      );
    } finally {
      unsub();
    }
  });
});
