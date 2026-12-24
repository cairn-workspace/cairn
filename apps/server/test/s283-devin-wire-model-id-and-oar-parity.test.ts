import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { machine as machineTable } from '../src/db/schema.js';
import { coordinatorRoute } from '../src/services/coordinator/coordinator-route.js';
import { resolveWorkerRouteCandidates } from '../src/services/oar/worker-dispatch-routing.js';
import { upsertRoutingRule } from '../src/services/providers/routing-rules.js';
import {
  listLiveModelCatalog,
  validateLiveModelRef,
  writeTopModels,
} from '../src/services/providers/top-models.js';
import { bootServer, insertMachine, issueApiKey } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

function setupServer() {
  const s = bootServer({ claimHoldMs: 100 });
  disposables.push(() => s.dispose());
  return s;
}

describe('s283: OAR harness coordinator parity & Devin ACP wire model IDs', () => {
  test('coordinatorRoute accepts OAR harnesses (claude-code, codex, devin) without pi-only refusal', async () => {
    const s = setupServer();
    const key = await issueApiKey(s);
    await s.app.request('/api/machine/enroll', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(
        readyMachine({ teamId: s.team.id, name: 'oar-mbp', cliVersion: '9.9.9' }),
      ),
    });
    const machineId = s.db.select().from(machineTable).get()!.id;

    for (const [provider, modelId] of [
      ['claude-code', 'claude-opus-4-6'],
      ['codex', 'gpt-5.4'],
      ['devin', 'swe-2-1-medium'],
    ] as const) {
      upsertRoutingRule(s.db, s.team.id, 'coordinator', {
        machineId,
        provider,
        modelId,
        thinkingLevel: null,
      });

      const route = coordinatorRoute(s.db, s.team.id);
      expect(route).toMatchObject({ provider, modelId });
    }
  });

  test('listLiveModelCatalog and validateLiveModelRef expose exact Devin ACP wire IDs (never stripped swe-2-1)', () => {
    const s = setupServer();
    const machineId = insertMachine(s, { name: 'devin-runner' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          devin: {
            installed: true,
            models: [
              { id: 'swe-2-1-medium', name: 'SWE-2.1 (Medium)' },
              { id: 'swe-2-1-high', name: 'SWE-2.1 (High)' },
              { id: 'swe-2-high', name: 'SWE-2 (High)' },
            ],
          },
          accounts: {
            devin: {
              activeAccountId: 'acct-1',
              accounts: [{ id: 'acct-1', label: 'Devin', state: 'signed-in', paused: false }],
            },
          },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    const catalog = listLiveModelCatalog(s.db, s.team.id, { provider: 'devin' });
    expect(catalog.models).toContain('devin/swe-2-1-medium');
    expect(catalog.models).not.toContain('devin/swe-2-1');

    const fromBare = validateLiveModelRef(s.db, s.team.id, {
      provider: 'devin',
      modelId: 'swe-2-1',
    });
    expect(fromBare.ok).toBe(true);
    expect(fromBare.canonical).toEqual({ provider: 'devin', modelId: 'swe-2-1-medium' });

    const fromWire = validateLiveModelRef(s.db, s.team.id, {
      provider: 'devin',
      modelId: 'swe-2-1-high',
    });
    expect(fromWire.ok).toBe(true);
    expect(fromWire.canonical).toEqual({ provider: 'devin', modelId: 'swe-2-1-medium' });
  });

  test('resolveWorkerRouteCandidates resolves Devin family IDs to exact ACP wire IDs across override, top_models, and coordinator_rule', () => {
    const s = setupServer();

    const overrideCandidates = resolveWorkerRouteCandidates(s.db, s.team.id, {
      overrideModel: { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: 'high' },
    });
    expect(overrideCandidates[0]).toMatchObject({
      runtime: 'devin',
      model: 'swe-2-1-medium',
      source: 'override',
    });

    writeTopModels(s.db, s.team.id, [
      { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: null },
    ]);
    const topCandidates = resolveWorkerRouteCandidates(s.db, s.team.id, {});
    expect(topCandidates[0]).toMatchObject({
      runtime: 'devin',
      model: 'swe-2-1-medium',
      source: 'top_models',
    });
  });

  test('resolveWorkerRouteCandidates falls back to advertised Devin model when effort suffix is absent from live ACP catalog', () => {
    const s = setupServer();
    const machineId = insertMachine(s, { name: 'devin-runner-live' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          devin: {
            installed: true,
            models: [
              { id: 'swe-2-1-medium', name: 'SWE-2.1 Medium' },
              { id: 'swe-2-high', name: 'SWE-2 High' },
            ],
          },
          accounts: {
            devin: {
              activeAccountId: 'acct-1',
              accounts: [{ id: 'acct-1', label: 'Devin', state: 'signed-in', paused: false }],
            },
          },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    const fallback = resolveWorkerRouteCandidates(s.db, s.team.id, {
      overrideModel: { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: 'xhigh' },
    });
    expect(fallback[0]).toMatchObject({
      runtime: 'devin',
      model: 'swe-2-1-medium',
      source: 'override',
    });

    const exact = resolveWorkerRouteCandidates(s.db, s.team.id, {
      overrideModel: { provider: 'devin', modelId: 'swe-2', thinkingLevel: 'high' },
    });
    expect(exact[0]).toMatchObject({
      runtime: 'devin',
      model: 'swe-2-high',
      source: 'override',
    });
  });
});
