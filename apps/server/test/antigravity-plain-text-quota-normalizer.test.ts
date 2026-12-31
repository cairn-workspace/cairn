import { join } from 'node:path';
import type { RawEvent } from '@botiverse/oar';
import {
  type AvailableInstallation,
  type OarRuntimeClient,
  runOarWorkerSession,
  type SessionOptions,
} from '@cairn/oar-runtime';
import type { MachineAccountEntry } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { quotaResetsAtOf } from '../src/accounts/providers/quota-wait.js';
import { selectCoordinatorAccount } from '../src/runtime/coordinator/coordinator-account.js';
import { settleCoordinatorQuotaFailure } from '../src/runtime/coordinator/coordinator-account-switch.js';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
  type ExtractedProviderFailure,
  openCoordinatorOarSession,
} from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { FAKE_ACCEPTED, makeFakeRuntime, makeFakeSession } from './fake-oar-session.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function agyFrame(
  sessionId: string,
  type: string,
  events: readonly Record<string, unknown>[],
  seq: number,
  receivedAt: number,
): RawEvent {
  return {
    sessionId,
    agentPath: [],
    seq,
    receivedAt,
    kind: 'frame',
    body: { type, events: events as never, native: {} },
  };
}

function seedAntigravityMachine(accounts: MachineAccountEntry[]) {
  const s = bootServer({ authToken: 'owner-token-8956' });
  disposables.push(() => s.dispose());
  insertMachine(s, {
    name: 'mac-mini-8956',
    kind: 'local',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      accounts: {
        antigravity: {
          activeAccountId: accounts[0]?.id ?? null,
          accounts,
        },
      },
    },
  });
  return s;
}

describe('issue #8956: native Antigravity plain-text quota normalization and 3p pool isolation', () => {
  test('Coordinator native antigravityRuntime intercepts plain-text Sonnet quota notice, switches to healthy 3p account, and preserves gemini eligibility', async () => {
    const now = Date.now();
    const s = seedAntigravityMachine([
      { id: 'acct-a', label: 'A', state: 'signed-in', paused: false },
      { id: 'acct-b', label: 'B', state: 'signed-in', paused: false },
    ]);
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const created = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
      dispatchClientMessageId: 'thread-8956-coord',
    });

    const listeners = new Set<(record: RawEvent) => void>();
    const runtime = makeFakeRuntime({
      id: 'antigravity',
      async session(_inst: AvailableInstallation, _opts: SessionOptions) {
        return makeFakeSession({
          id: 'native-agy-8956',
          rawEvents(observer) {
            listeners.add(observer);
            return () => listeners.delete(observer);
          },
        });
      },
    });

    const failures: ExtractedProviderFailure[] = [];
    const seenRaw: RawEvent[] = [];
    const live = await openCoordinatorOarSession({
      sessionId: created.session.id,
      runtime: 'antigravity',
      model: 'claude-sonnet-5',
      registry: createCoordinatorRuntimeRegistry({ overrides: { antigravity: runtime } }),
      store,
      lifecycleStore: createCoordinatorLifecycleStore({ db: s.db, streamsDir }),
      cwd: s.dataDir,
      onProviderFailure: (ev) => failures.push(ev),
      onRawEvent: (rec) => seenRaw.push(rec),
    });
    disposables.push(() => live.dispose());

    const emit = (rec: RawEvent) => {
      for (const fn of listeners) fn(rec);
    };
    const notice =
      '\n\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m.\n';
    emit(
      agyFrame(
        'native-agy-8956',
        'usage_update',
        [{ kind: 'usage', usage: { input: 5, output: 1 } }],
        1,
        now,
      ),
    );
    emit(
      agyFrame(
        'native-agy-8956',
        'agent_message_chunk',
        [{ kind: 'text_delta', text: notice }],
        2,
        now,
      ),
    );
    emit(
      agyFrame(
        'native-agy-8956',
        'session/prompt',
        [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
        3,
        now,
      ),
    );
    await live.waitForIdle();

    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ failure: 'quota', quotaGroup: '3p' });
    const endFrame = seenRaw.at(-1);
    expect(endFrame?.kind === 'frame' ? endFrame.body.events[0] : null).toMatchObject({
      kind: 'turn_ended',
      outcome: { kind: 'failed', failure: 'quota', quotaGroup: '3p' },
    });
    expect(store.readAll(created.session.id).some((r) => r.kind === 'assistant')).toBe(false);

    const settled = settleCoordinatorQuotaFailure(
      { db: s.db, hub: s.hub, machineHub: s.machineHub },
      {
        teamId: s.team.id,
        runtime: 'antigravity',
        fromAccountId: 'acct-a',
        boundAccountId: 'acct-a',
        model: 'claude-sonnet-5',
        quotaGroup: failures[0]?.quotaGroup,
        resetsAt: quotaResetsAtOf(failures[0]!),
      },
    );
    expect(settled.kind).toBe('switched');
    if (settled.kind === 'switched') {
      expect(settled.account.id).toBe('acct-b');
    }

    const sOnlyA = seedAntigravityMachine([
      { id: 'acct-only', label: 'Only', state: 'signed-in', paused: false },
    ]);
    const exhausted = settleCoordinatorQuotaFailure(
      { db: sOnlyA.db, hub: sOnlyA.hub, machineHub: sOnlyA.machineHub },
      {
        teamId: sOnlyA.team.id,
        runtime: 'antigravity',
        fromAccountId: 'acct-only',
        boundAccountId: 'acct-only',
        model: 'claude-sonnet-5',
        quotaGroup: failures[0]?.quotaGroup,
        resetsAt: quotaResetsAtOf(failures[0]!),
      },
    );
    expect(exhausted.kind).toBe('exhausted');
    if (exhausted.kind === 'exhausted') {
      expect(exhausted.retryAt).toBeGreaterThan(now);
    }

    const geminiSelection = selectCoordinatorAccount(
      { db: sOnlyA.db, homeDir: undefined },
      { teamId: sOnlyA.team.id, runtime: 'antigravity', model: 'gemini-2.5-pro', now },
    );
    expect(geminiSelection).toMatchObject({ kind: 'selected', account: { id: 'acct-only' } });
  });

  test('Worker native antigravity session converts plain-text 5-hour third-party quota notice into failed quota outcome without assistant bubble', async () => {
    const now = Date.now();
    const listeners = new Set<(record: RawEvent) => void>();
    const emittedParts: Array<{ kind: string; payload: unknown }> = [];
    const fakeSession = makeFakeSession({
      id: 'native-worker-8956',
      rawEvents(observer) {
        listeners.add(observer);
        return () => listeners.delete(observer);
      },
      async prompt() {
        const emit = (rec: RawEvent) => {
          for (const fn of listeners) fn(rec);
        };
        emit(
          agyFrame(
            'native-worker-8956',
            'agent_message_chunk',
            [
              {
                kind: 'text_delta',
                text: '\u26a0 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1h15m.',
              },
            ],
            1,
            now,
          ),
        );
        emit(
          agyFrame(
            'native-worker-8956',
            'session/prompt',
            [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
            2,
            now,
          ),
        );
        return FAKE_ACCEPTED;
      },
      async deliver() {
        const emit = (rec: RawEvent) => {
          for (const fn of listeners) fn(rec);
        };
        emit(
          agyFrame(
            'native-worker-8956',
            'agent_message_chunk',
            [
              {
                kind: 'text_delta',
                text: '\u26a0 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1h15m.',
              },
            ],
            1,
            now,
          ),
        );
        emit(
          agyFrame(
            'native-worker-8956',
            'session/prompt',
            [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
            2,
            now,
          ),
        );
        return { landed: 'prompted', inputId: 'deliver-1', result: FAKE_ACCEPTED } as never;
      },
    });
    const client: OarRuntimeClient = {
      probeInstallation: async () => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: '/usr/local/bin/agy',
        version: '1.5.13',
      }),
      openSession: async () => fakeSession,
    };

    let lastGlobalSeq = 0;
    const result = await runOarWorkerSession(
      {
        sessionId: 'worker-8956',
        runEpoch: 1,
        runtime: 'antigravity',
        model: 'claude-sonnet-5',
        prompt: 'implement feature',
        cwd: '/tmp',
      },
      {
        createClient: () => client,
        append: async (req) => {
          for (const rec of req.records) {
            emittedParts.push({ kind: rec.kind, payload: rec.payload });
          }
          lastGlobalSeq += req.records.length;
          return {
            sessionId: req.sessionId,
            runEpoch: req.runEpoch,
            accepted: req.records.length,
            duplicates: 0,
            lastGlobalSeq,
          };
        },
        reportStatus: async () => {},
      },
    );

    expect(result.status).toBe('failed');
    expect(emittedParts.some((p) => p.kind === 'assistant')).toBe(false);
    expect(
      emittedParts.some(
        (p) =>
          p.kind === 'error' &&
          typeof p.payload === 'object' &&
          p.payload !== null &&
          (p.payload as { failure?: unknown }).failure === 'quota' &&
          (p.payload as { quotaGroup?: unknown }).quotaGroup === '3p',
      ),
    ).toBe(true);
  });

  test('Coordinator keeps quoted quota prose as completed assistant reply with zero provider failure', async () => {
    const now = Date.now();
    const s = seedAntigravityMachine([
      { id: 'acct-a', label: 'A', state: 'signed-in', paused: false },
    ]);
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const created = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
      dispatchClientMessageId: 'thread-8956-quoted',
    });
    const listeners = new Set<(record: RawEvent) => void>();
    const runtime = makeFakeRuntime({
      id: 'antigravity',
      async session() {
        return makeFakeSession({
          id: 'native-agy-quoted',
          rawEvents(observer) {
            listeners.add(observer);
            return () => listeners.delete(observer);
          },
        });
      },
    });
    const failures: ExtractedProviderFailure[] = [];
    const live = await openCoordinatorOarSession({
      sessionId: created.session.id,
      runtime: 'antigravity',
      model: 'claude-sonnet-5',
      registry: createCoordinatorRuntimeRegistry({ overrides: { antigravity: runtime } }),
      store,
      lifecycleStore: createCoordinatorLifecycleStore({ db: s.db, streamsDir }),
      cwd: s.dataDir,
      onProviderFailure: (ev) => failures.push(ev),
    });
    disposables.push(() => live.dispose());

    const emit = (rec: RawEvent) => {
      for (const fn of listeners) fn(rec);
    };
    emit(
      agyFrame(
        'native-agy-quoted',
        'agent_message_chunk',
        [
          {
            kind: 'text_delta',
            text: 'The CLI printed: Individual quota reached. Resets in 2h30m.',
          },
        ],
        1,
        now,
      ),
    );
    emit(
      agyFrame(
        'native-agy-quoted',
        'session/prompt',
        [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
        2,
        now,
      ),
    );
    await live.waitForIdle();

    expect(failures).toHaveLength(0);
    expect(store.readAll(created.session.id).some((r) => r.kind === 'assistant')).toBe(true);
  });
});
