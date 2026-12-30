import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensureStandardCliPathsInEnv } from '@cairn/oar-runtime';
import {
  OAR_HARNESS_ACCOUNT_VENDORS,
  OAR_MANAGED_HARNESSES,
  type OarSessionStatus,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  project as projectTable,
  providerCredentialState,
  provider as providerTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { todoPhaseForWorkerSessionStatus } from '../src/services/oar/oar-worker-todo-sync.js';
import { resolveWorkerRouteCandidates } from '../src/services/oar/worker-dispatch-routing.js';
import { DEFAULT_QUOTA_COOLDOWN_MS } from '../src/services/oar/worker-dispatch-runner-selection.js';
import { getModelSources } from '../src/services/providers/providers.js';
import {
  harnessRuntimeForProvider,
  harnessRuntimeForTeamProvider,
  workerToolsRefusal,
} from '../src/services/tasks/dispatch-eligibility.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

function activeQuotaCooldownUntil(
  db: TestServer['db'],
  teamId: string,
  providerKey: string,
): number | null {
  const row = db
    .select()
    .from(providerCredentialState)
    .where(
      and(
        eq(providerCredentialState.provider, providerKey),
        eq(providerCredentialState.credentialFingerprint, `${teamId}:${providerKey}`),
      ),
    )
    .get();
  if (row === undefined || row.state !== 'usage_limit') return null;
  const until =
    typeof row.resetAt === 'number' && Number.isFinite(row.resetAt)
      ? row.resetAt
      : row.updatedAt + DEFAULT_QUOTA_COOLDOWN_MS;
  return until > Date.now() ? until : null;
}

describe('s265 all-24-harness catalog, fail-closed routing, and SessionStatus->TodoPhase', () => {
  test('catalog-driven model-sources surfaces all 24 OAR harnesses', async () => {
    const s = await bootServer();
    try {
      const now = Date.now();
      const accountVendorSet = new Set<string>(OAR_HARNESS_ACCOUNT_VENDORS);
      s.db
        .insert(providerTable)
        .values({
          id: 'prov-s265-pi-openai',
          teamId: s.team.id,
          providerId: 'openai',
          label: 'OpenAI',
          baseUrl: 'https://api.openai.com/v1',
          api: 'openai-responses',
          apiKeyCipher: 'encrypted-placeholder-cipher',
          compat: {},
          models: [{ id: 'gpt-5', name: 'GPT-5' }],
          createdBy: s.user.id,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      for (const h of OAR_MANAGED_HARNESSES) {
        if (h.id === 'pi' || accountVendorSet.has(h.id)) continue;
        s.db
          .insert(providerTable)
          .values({
            id: `prov-s265-cat-${h.id}`,
            teamId: s.team.id,
            providerId: h.id,
            label: h.label,
            baseUrl: 'https://example.invalid/v1',
            api: 'openai-completions',
            apiKeyCipher: 'encrypted-placeholder-cipher',
            compat: {},
            models: [],
            createdBy: s.user.id,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }
      const accounts = Object.fromEntries(
        OAR_HARNESS_ACCOUNT_VENDORS.map((vendor) => [
          vendor,
          {
            activeAccountId: `acct-${vendor}`,
            accounts: [
              { id: `acct-${vendor}`, label: vendor, state: 'signed-in' as const, paused: false },
            ],
            canSignIn: true,
          },
        ]),
      );
      insertMachine(s, {
        name: 's265-matrix-runner',
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts,
          runtimes: OAR_MANAGED_HARNESSES.map((h) => ({
            runtime: h.id,
            installState: 'available' as const,
            version: h.id === 'codebuddy' ? '2.190.0' : '1.0.0-s265',
            installable: true,
            authState: 'logged_in' as const,
            models: [{ id: `${h.id}-default-model`, name: `${h.label} Default` }],
            probedAt: now,
          })),
          devin: {
            installed: true,
            version: '1.0.0',
            models: [{ id: 'swe-2-1-xhigh', name: 'SWE 2.1 xHigh' }],
          },
          antigravity: {
            installed: true,
            version: '1.0.0',
            authenticated: true,
            models: [{ id: 'agy-default', name: 'Antigravity Default' }],
          },
        },
      });
      const env = getModelSources(s.ctx, s.team.id);
      const res = await s.app.request(`/api/teams/${s.team.id}/model-sources`);
      expect(res.status).toBe(200);
      const httpEnv = (await res.json()) as {
        sources: Array<{
          runtime: string;
          provider?: string;
          installed: boolean;
          runnable?: boolean;
        }>;
      };
      for (const h of OAR_MANAGED_HARNESSES) {
        const match = (src: { runtime: string; provider?: string }) =>
          src.runtime === h.id ||
          (h.id === 'claude' && src.runtime === 'claude-code') ||
          src.provider === h.id;
        const found = env.sources.find(match);
        if (workerToolsRefusal(h.id) !== null) {
          expect(found, `${h.id} cannot run Cairn workers`).toBeUndefined();
          expect(httpEnv.sources.find(match), `HTTP ${h.id}`).toBeUndefined();
          continue;
        }
        expect(found, `missing ${h.id}`).toBeDefined();
        expect(found?.installed, `${h.id} installed`).toBe(true);
        expect(found?.runnable, `${h.id} runnable`).toBe(true);
        expect(httpEnv.sources.find(match), `HTTP missing ${h.id}`).toBeDefined();
      }
    } finally {
      s.dispose();
    }
  });

  test('fail-closed routing never falls back any non-Pi OAR harness to pi', async () => {
    const s = await bootServer();
    try {
      const now = Date.now();
      const nonPi = OAR_MANAGED_HARNESSES.filter((h) => h.id !== 'pi');
      for (const h of nonPi) {
        s.db
          .insert(providerTable)
          .values({
            id: `prov-s265-${h.id}`,
            teamId: s.team.id,
            providerId: h.id,
            label: h.label,
            baseUrl: 'https://example.invalid/v1',
            api: 'openai-completions',
            apiKeyCipher: 'encrypted-placeholder-cipher',
            compat: {},
            models: [],
            createdBy: s.user.id,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }
      for (const h of nonPi) {
        expect(harnessRuntimeForProvider(h.id)).toBe(h.id);
        expect(harnessRuntimeForTeamProvider(s.db, s.team.id, h.id)).toBe(h.id);
        const cands = resolveWorkerRouteCandidates(s.db, s.team.id, {
          overrideModel: { provider: h.id, modelId: `${h.id}-model-1` },
        });
        expect(cands[0]?.runtime).toBe(h.id);
      }
      const devinExplicit = resolveWorkerRouteCandidates(s.db, s.team.id, {
        overrideModel: { provider: 'devin', modelId: 'swe-2-1-xhigh' },
      });
      expect(devinExplicit[0]?.runtime).toBe('devin');

      expect(harnessRuntimeForTeamProvider(s.db, s.team.id, 'opencode-go')).toBe('opencode');
      s.db
        .insert(providerTable)
        .values({
          id: 'prov-s265-opencode-go',
          teamId: s.team.id,
          providerId: 'opencode-go',
          label: 'OpenCode Go',
          baseUrl: 'https://example.invalid/v1',
          api: 'openai-completions',
          apiKeyCipher: 'encrypted-placeholder-cipher',
          compat: {},
          models: [],
          createdBy: s.user.id,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      expect(harnessRuntimeForTeamProvider(s.db, s.team.id, 'opencode-go')).toBe('pi');
    } finally {
      s.dispose();
    }
  });

  test('ensureStandardCliPathsInEnv includes Homebrew and ~/.local/bin', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
    const nextPath = ensureStandardCliPathsInEnv(env);
    const parts = nextPath.split(':');
    expect(parts).toContain('/home/linuxbrew/.linuxbrew/bin');
    expect(parts).toContain('/opt/homebrew/bin');
    expect(parts).toContain('/usr/local/bin');
    expect(parts).toContain(join(homedir(), '.local', 'bin'));
    expect(env.PATH).toBe(nextPath);
  });

  test('exhaustive OarSessionStatus -> TodoPhase mapping and live status exits', async () => {
    const expectedMap: Record<OarSessionStatus, 'building' | 'done' | 'failed' | 'stopped' | null> =
      {
        opening: null,
        active: 'building',
        stopping: null,
        warm_idle: null,
        waiting_approval: null,
        waiting_question: null,
        needs_attention: null,
        parked_offline: null,
        completed: 'done',
        failed: 'failed',
        rate_limited: 'failed',
        interrupted: 'failed',
        disposed: 'stopped',
      };
    for (const st of Object.keys(expectedMap) as OarSessionStatus[]) {
      expect(todoPhaseForWorkerSessionStatus(st)).toBe(expectedMap[st]);
    }
    const s = await bootServer();
    try {
      const now = Date.now();
      const mId = insertMachine(s, { name: 's265-phase-runner' });
      const mToken = 's265-phase-machine-token';
      s.db
        .update(machineTable)
        .set({ tokenHash: sha256Hex(mToken) })
        .where(eq(machineTable.id, mId))
        .run();
      const projId = 'proj-s265-phase';
      s.db.insert(projectTable).values({ id: projId, teamId: s.team.id, name: 's265' }).run();
      const cases: Array<{ status: OarSessionStatus; expectedPhase: string }> = [
        { status: 'completed', expectedPhase: 'needs_input' },
        { status: 'failed', expectedPhase: 'failed' },
        { status: 'rate_limited', expectedPhase: 'failed' },
        { status: 'interrupted', expectedPhase: 'failed' },
        { status: 'disposed', expectedPhase: 'stopped' },
      ];
      for (const [idx, tc] of cases.entries()) {
        const sid = `sess-s265-matrix-${tc.status}`;
        const tid = `todo-s265-matrix-${tc.status}`;
        s.db
          .insert(sessionTable)
          .values({
            id: sid,
            teamId: s.team.id,
            projectId: projId,
            kind: 'worker',
            runtime: 'devin',
            machineId: mId,
            status: 'active',
            runEpoch: 1,
            epochCursors: {},
            createdAt: now,
            updatedAt: now,
          })
          .run();
        s.db
          .insert(todoTable)
          .values({
            id: tid,
            teamId: s.team.id,
            projectId: projId,
            seqNum: idx + 1,
            title: `s265 ${tc.status}`,
            spec: 'test',
            phase: 'building',
            phaseAt: now,
            latestBuildId: sid,
            createdBy: s.user.id,
            v: 1,
          })
          .run();
        const res = await s.app.request(`/api/machine/oar/sessions/${sid}/status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mToken}` },
          body: JSON.stringify({ sessionId: sid, runEpoch: 1, status: tc.status }),
        });
        expect(res.status).toBe(200);
        expect(s.db.select().from(todoTable).where(eq(todoTable.id, tid)).get()?.phase).toBe(
          tc.expectedPhase,
        );
      }

      expect(activeQuotaCooldownUntil(s.db, s.team.id, 'devin')).not.toBeNull();
      for (const h of OAR_MANAGED_HARNESSES) {
        if (h.id === 'pi') continue;
        s.ctx.providerCredentialStateMachine.recordFailure({
          provider: h.id,
          credentialFingerprint: `${s.team.id}:${h.id}`,
          failure: 'quota',
          reason: 'usage limit reached',
        });
        expect(activeQuotaCooldownUntil(s.db, s.team.id, h.id), `${h.id} cooldown`).not.toBeNull();
      }
    } finally {
      s.dispose();
    }
  });
});
