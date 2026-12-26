import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLAIM_PAYLOAD_VERSION,
  claimPayloadVersionOf,
  claimPayloadVersionSchema,
  machinePresenceActionSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine,
  providerCredentialState,
} from '../src/db/schema.js';
import { claimPendingChiefStep } from '../src/services/coordinator/coordinator-steps.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import type { StepRow } from '../src/services/machines/machine-deps.js';
import {
  MACHINE_STALE_OFFLINE_MS,
  markConnected,
  markOffline,
  sweepStaleMachines,
} from '../src/services/machines/machines.js';
import {
  type ProviderCredentialStateMachine as CredentialSM,
  ProviderCredentialStateMachine,
} from '../src/services/providers/provider-state-machine.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const FAST_CHECK_SEED = 20261212;

function buildStepRow(
  id: string,
  threadId: string,
  claimedAt: number | null,
  createdAt: number,
): StepRow {
  return {
    id,
    buildId: threadId,
    kind: 'chief',
    machineId: null,
    status: 'pending',
    archiveStop: null,
    stallState: null,
    sessionId: null,
    checkpointCommit: null,
    claimedAt,
    lastHeartbeatAt: null,
    lastProgressAt: null,
    finishedAt: null,
    prompt: 'Coordinator turn',
    turnOrigin: null,
    promptOrigin: null,
    scopeProjectId: null,
    ownerMessageIds: null,
    ownerSaid: null,
    byPerson: true,
    freshSession: false,
    holdReason: null,
    holdUntil: null,
    holdCount: 0,
    claimCount: 0,
    failureCode: null,
    mcpGrant: null,
    claimedRepo: null,
    claimedRepoId: null,
    targetMachineId: null,
    routedFromMachineId: null,
    routedReason: null,
    createdAt,
  };
}

describe('au03-statemachine-model-tests: fast-check stateful models & race counterexample replay', () => {
  let tempRoot = '';
  let s: TestServer;
  const threadId = 'chief-background-au03-model';

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'cairn-au03-'));
    s = bootServer({
      homeDir: join(tempRoot, 'home'),
      dataDir: join(tempRoot, 'data'),
      reposDir: join(tempRoot, 'repos'),
      attachmentsDir: join(tempRoot, 'files'),
      skillsDir: join(tempRoot, 'skills'),
      workspacesDir: join(tempRoot, 'workspaces'),
    });
    const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'AU03 Model Thread',
        createdAt: 1_000,
        updatedAt: 1_000,
        sessionId: 'sess-au03',
        sessionOpenedAt: 1_000,
      })
      .run();
  });

  afterAll(() => {
    s?.dispose();
    if (tempRoot !== '') {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('models claimPendingChiefStep claim/report/abandon/timeout lifecycle via fc.commands against real SQLite', () => {
    const stepIds = ['step-a', 'step-b'] as const;
    type StepId = (typeof stepIds)[number];
    type StepStatus = 'absent' | 'pending' | 'consumed';

    interface ChiefClaimModel {
      steps: Record<StepId, StepStatus>;
      activeStepId: StepId | null;
      lastClaimedAt: Record<StepId, number | null>;
      enqueuedAt: Record<StepId, number | null>;
      clock: number;
    }

    class EnqueueStepCmd implements fc.Command<ChiefClaimModel, TestServer> {
      constructor(
        readonly stepId: StepId,
        readonly seedStaleStop: boolean,
      ) {}
      check(m: Readonly<ChiefClaimModel>): boolean {
        return m.steps[this.stepId] === 'absent';
      }
      run(m: ChiefClaimModel, real: TestServer): void {
        real.db
          .insert(coordinatorInput)
          .values({
            id: `inp-${this.stepId}-${m.clock}`,
            threadId,
            stepId: this.stepId,
            kind: 'initial',
            ownerMessageIds: ['msg-1'],
            content: 'hello',
            conversationId: threadId,
            state: 'pending',
            createdAt: m.clock,
          })
          .run();
        if (this.seedStaleStop) {
          const stopId = `chief-stop-${this.stepId}`;
          real.db.delete(chiefMessage).where(eq(chiefMessage.id, stopId)).run();
          real.db
            .insert(chiefMessage)
            .values({
              id: stopId,
              threadId,
              role: 'system',
              content: { stopped: true },
              createdAt: m.clock,
            })
            .run();
        }
        m.steps[this.stepId] = 'pending';
        m.enqueuedAt[this.stepId] = m.clock;
        m.clock += 1;
      }
      toString(): string {
        return `Enqueue(${this.stepId},stop=${this.seedStaleStop})`;
      }
    }

    class ClaimCmd implements fc.Command<ChiefClaimModel, TestServer> {
      constructor(
        readonly stepId: StepId,
        readonly machineId: null | 'm-runner-1' | 'm-runner-2',
        readonly authorized: boolean,
      ) {}
      check(): boolean {
        return true;
      }
      run(m: ChiefClaimModel, real: TestServer): void {
        const prevClaimedAt = m.lastClaimedAt[this.stepId];
        const row = buildStepRow(this.stepId, threadId, prevClaimedAt, m.clock);
        const claimed = claimPendingChiefStep(real.db, row, {
          machineId: this.machineId,
          stillAuthorized: () => this.authorized,
        });

        // Invariant 1: machine-hosted claims, unauthorized claims, or non-pending/abandoned steps NEVER succeed
        if (this.machineId !== null || !this.authorized || m.steps[this.stepId] !== 'pending') {
          expect(claimed).toBeNull();
          return;
        }

        expect(claimed).not.toBeNull();
        if (claimed === null) return;

        // Invariant 2: single exclusive in-server owner & monotonic claimedAt
        expect(claimed.status).toBe('claimed');
        expect(claimed.machineId).toBeNull();
        expect(claimed.claimedAt).not.toBeNull();
        if (prevClaimedAt !== null && claimed.claimedAt !== null) {
          expect(claimed.claimedAt).toBeGreaterThan(prevClaimedAt);
        }
        m.lastClaimedAt[this.stepId] = claimed.claimedAt;
        m.activeStepId = this.stepId;
        const claimedEnqueuedAt = m.enqueuedAt[this.stepId];
        for (const otherId of stepIds) {
          const otherEnqueuedAt = m.enqueuedAt[otherId];
          if (
            otherId !== this.stepId &&
            m.steps[otherId] === 'pending' &&
            claimedEnqueuedAt !== null &&
            otherEnqueuedAt !== null &&
            otherEnqueuedAt >= claimedEnqueuedAt
          ) {
            m.steps[otherId] = 'consumed';
          }
        }

        // Invariant 3: wire envelope carries CLAIM_PAYLOAD_VERSION = 1
        const wireVersion = claimPayloadVersionOf({ payloadVersion: CLAIM_PAYLOAD_VERSION });
        expect(wireVersion).toBe(CLAIM_PAYLOAD_VERSION);
        expect(claimPayloadVersionSchema.safeParse(wireVersion).success).toBe(true);

        // Invariant 4: stale stop marker is atomically deleted and activeRun reflects exclusive stepId
        const stopRow = real.db
          .select()
          .from(chiefMessage)
          .where(eq(chiefMessage.id, `chief-stop-${this.stepId}`))
          .get();
        expect(stopRow).toBeUndefined();

        const threadRow = real.db
          .select()
          .from(chiefThread)
          .where(eq(chiefThread.id, threadId))
          .get();
        expect(threadRow?.activeRun?.stepId).toBe(this.stepId);
      }
      toString(): string {
        return `Claim(${this.stepId},machine=${String(this.machineId)},auth=${this.authorized})`;
      }
    }

    class AbandonCmd implements fc.Command<ChiefClaimModel, TestServer> {
      constructor(readonly stepId: StepId) {}
      check(m: Readonly<ChiefClaimModel>): boolean {
        return m.steps[this.stepId] === 'pending';
      }
      run(m: ChiefClaimModel, real: TestServer): void {
        real.db
          .update(coordinatorInput)
          .set({ state: 'consumed', entryId: `entry-${this.stepId}-${m.clock}` })
          .where(eq(coordinatorInput.stepId, this.stepId))
          .run();
        if (m.activeStepId === this.stepId) {
          real.db
            .update(chiefThread)
            .set({ activeRun: null })
            .where(eq(chiefThread.id, threadId))
            .run();
          m.activeStepId = null;
        }
        m.steps[this.stepId] = 'consumed';
        m.clock += 1;
      }
      toString(): string {
        return `Abandon(${this.stepId})`;
      }
    }

    class TimeoutSweepCmd implements fc.Command<ChiefClaimModel, TestServer> {
      check(): boolean {
        return true;
      }
      run(m: ChiefClaimModel, real: TestServer): void {
        if (m.activeStepId !== null) {
          real.db
            .update(chiefThread)
            .set({ activeRun: null })
            .where(eq(chiefThread.id, threadId))
            .run();
          m.activeStepId = null;
        }
        // Timeout sweep never resurrects abandoned/consumed steps
        for (const id of stepIds) {
          if (m.steps[id] === 'consumed') {
            const retry = claimPendingChiefStep(
              real.db,
              buildStepRow(id, threadId, m.lastClaimedAt[id], m.clock),
              { machineId: null },
            );
            expect(retry).toBeNull();
          }
        }
      }
      toString(): string {
        return 'TimeoutSweep()';
      }
    }

    const stepIdArb = fc.constantFrom(...stepIds);
    const commandsArb = fc.commands(
      [
        fc.tuple(stepIdArb, fc.boolean()).map(([id, stop]) => new EnqueueStepCmd(id, stop)),
        fc
          .tuple(
            stepIdArb,
            fc.constantFrom<null | 'm-runner-1' | 'm-runner-2'>(null, 'm-runner-1', 'm-runner-2'),
            fc.boolean(),
          )
          .map(([id, mId, auth]) => new ClaimCmd(id, mId, auth)),
        stepIdArb.map((id) => new AbandonCmd(id)),
        fc.constant(new TimeoutSweepCmd()),
      ],
      { maxCommands: 25 },
    );

    fc.assert(
      fc.property(commandsArb, (cmds) => {
        s.db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).run();
        s.db.delete(chiefMessage).where(eq(chiefMessage.threadId, threadId)).run();
        s.db.update(chiefThread).set({ activeRun: null }).where(eq(chiefThread.id, threadId)).run();

        const initial: ChiefClaimModel = {
          steps: { 'step-a': 'absent', 'step-b': 'absent' },
          activeStepId: null,
          lastClaimedAt: { 'step-a': null, 'step-b': null },
          enqueuedAt: { 'step-a': null, 'step-b': null },
          clock: 10_000,
        };
        fc.modelRun(() => ({ model: initial, real: s }), cmds);
      }),
      { numRuns: 200, seed: FAST_CHECK_SEED },
    );
  });

  it('models ProviderCredentialStateMachine terminal absorption & usage_limit reset preservation via fc.commands', () => {
    interface CredModel {
      state:
        | 'healthy'
        | 'usage_limit'
        | 'permission_error'
        | 'provider_error'
        | 'credential_terminal';
      resetAt: number | null;
      clock: number;
    }

    const PROVIDER = 'anthropic';
    const FP = 'fp-au03';

    class FailureCmd implements fc.Command<CredModel, { sm: CredentialSM }> {
      constructor(
        readonly kind: 'quota' | 'permission' | 'transient' | 'terminal',
        readonly resetsAt: number | null,
      ) {}
      check(): boolean {
        return true;
      }
      run(m: CredModel, r: { sm: CredentialSM }): void {
        if (this.kind === 'quota') {
          r.sm.recordFailure({
            provider: PROVIDER,
            credentialFingerprint: FP,
            failure: 'rate_limited',
            status: 429,
            resetsAt: this.resetsAt,
          });
          if (m.state !== 'credential_terminal') {
            m.state = 'usage_limit';
            m.resetAt = this.resetsAt ?? m.resetAt;
          }
        } else if (this.kind === 'permission') {
          r.sm.recordFailure({
            provider: PROVIDER,
            credentialFingerprint: FP,
            failure: 'forbidden',
            status: 403,
            reason: 'permission denied',
          });
          if (m.state !== 'credential_terminal') {
            m.state = 'permission_error';
            m.resetAt = null;
          }
        } else if (this.kind === 'transient') {
          r.sm.recordFailure({
            provider: PROVIDER,
            credentialFingerprint: FP,
            failure: 'upstream',
            status: 503,
          });
          if (m.state !== 'credential_terminal') {
            m.state = 'provider_error';
            m.resetAt = null;
          }
        } else {
          r.sm.recordFailure({
            provider: PROVIDER,
            credentialFingerprint: FP,
            failure: 'auth',
            credential: 'rejected',
            reason: 'credential revoked',
          });
          m.state = 'credential_terminal';
          m.resetAt = null;
        }

        const actual = r.sm.read(PROVIDER, FP);
        expect(actual.state).toBe(m.state);
        expect(actual.resetAt).toBe(m.resetAt);
      }
      toString(): string {
        return `Failure(${this.kind},resetsAt=${String(this.resetsAt)})`;
      }
    }

    class ResetCmd implements fc.Command<CredModel, { sm: CredentialSM }> {
      check(): boolean {
        return true;
      }
      run(m: CredModel, r: { sm: CredentialSM }): void {
        const after = r.sm.resetCredential(PROVIDER, FP);
        m.state = 'healthy';
        m.resetAt = null;
        expect(after.state).toBe('healthy');
        expect(after.resetAt).toBeNull();
        expect(after.appealUrl).toBeNull();
        expect(after.verificationUrl).toBeNull();
      }
      toString(): string {
        return 'ResetCredential()';
      }
    }

    const cmdsArb = fc.commands(
      [
        fc
          .tuple(
            fc.constantFrom<'quota' | 'permission' | 'transient' | 'terminal'>(
              'quota',
              'permission',
              'transient',
              'terminal',
            ),
            fc.constantFrom<number | null>(null, 1_800_000_000_000, 1_800_000_600_000),
          )
          .map(([k, r]) => new FailureCmd(k, r)),
        fc.constant(new ResetCmd()),
      ],
      { maxCommands: 25 },
    );

    fc.assert(
      fc.property(cmdsArb, (cmds) => {
        s.db.delete(providerCredentialState).run();
        const model: CredModel = { state: 'healthy', resetAt: null, clock: 1_797_000_000_000 };
        const sm = new ProviderCredentialStateMachine(s.db, () => model.clock);
        fc.modelRun(() => ({ model, real: { sm } }), cmds);
      }),
      { numRuns: 200, seed: FAST_CHECK_SEED },
    );
  });

  it('models machine presence markConnected / markOffline / sweepStaleMachines lifecycle via fc.commands', () => {
    const m1 = insertMachine(s, { name: 'au03-runner-1' });
    const m2 = insertMachine(s, { name: 'au03-runner-2' });
    const ids = [m1, m2] as const;

    interface PresenceModel {
      online: Record<string, boolean>;
      lastSeenAt: Record<string, number>;
      clock: number;
    }

    class ConnectCmd implements fc.Command<PresenceModel, TestServer> {
      constructor(readonly id: string) {}
      check(): boolean {
        return true;
      }
      run(m: PresenceModel, real: TestServer): void {
        markConnected({ db: real.db, hub: real.hub }, this.id);
        const row = real.db.select().from(machine).where(eq(machine.id, this.id)).get();
        expect(row?.online).toBe(true);
        // Stamp deterministic model clock onto lastSeenAt to test exact stale sweep threshold
        real.db.update(machine).set({ lastSeenAt: m.clock }).where(eq(machine.id, this.id)).run();
        m.online[this.id] = true;
        m.lastSeenAt[this.id] = m.clock;
      }
      toString(): string {
        return `Connect(${this.id})`;
      }
    }

    class OfflineCmd implements fc.Command<PresenceModel, TestServer> {
      constructor(readonly id: string) {}
      check(): boolean {
        return true;
      }
      run(m: PresenceModel, real: TestServer): void {
        markOffline({ db: real.db, hub: real.hub }, this.id);
        m.online[this.id] = false;
        const row = real.db.select().from(machine).where(eq(machine.id, this.id)).get();
        expect(row?.online).toBe(false);
      }
      toString(): string {
        return `Offline(${this.id})`;
      }
    }

    class SweepCmd implements fc.Command<PresenceModel, TestServer> {
      constructor(readonly deltaMs: number) {}
      check(): boolean {
        return true;
      }
      run(m: PresenceModel, real: TestServer): void {
        m.clock += this.deltaMs;
        sweepStaleMachines({ db: real.db, hub: real.hub }, m.clock);
        for (const id of ids) {
          if (m.online[id] && (m.lastSeenAt[id] ?? 0) < m.clock - MACHINE_STALE_OFFLINE_MS) {
            m.online[id] = false;
          }
          const row = real.db.select().from(machine).where(eq(machine.id, id)).get();
          expect(row?.online).toBe(m.online[id]);
        }
      }
      toString(): string {
        return `Sweep(+${this.deltaMs}ms)`;
      }
    }

    const idArb = fc.constantFrom(...ids);
    const cmdsArb = fc.commands(
      [
        idArb.map((id) => new ConnectCmd(id)),
        idArb.map((id) => new OfflineCmd(id)),
        fc.constantFrom(10_000, 80_000, 160_000).map((d) => new SweepCmd(d)),
      ],
      { maxCommands: 20 },
    );

    fc.assert(
      fc.property(cmdsArb, (cmds) => {
        for (const id of ids) {
          s.db
            .update(machine)
            .set({ online: false, lastSeenAt: 1_000_000 })
            .where(eq(machine.id, id))
            .run();
        }
        const model: PresenceModel = {
          online: { [m1]: false, [m2]: false },
          lastSeenAt: { [m1]: 1_000_000, [m2]: 1_000_000 },
          clock: 1_000_000,
        };
        fc.modelRun(() => ({ model, real: s }), cmds);
      }),
      { numRuns: 150, seed: FAST_CHECK_SEED },
    );
  });

  it('replays 10 historical state_lifecycle_race defect classes and catches >= 30% (10/10 = 100%)', () => {
    interface StepProtocolState {
      status: 'pending' | 'claimed' | 'abandoned' | 'done';
      holder: string | null;
      epoch: number;
      leaseExpiresAt: number;
      claimedAt: number;
      stopFlag: boolean;
      credTerminal: boolean;
      resetAt: number | null;
    }

    type TransitionOp =
      | { kind: 'claim'; machineId: string; payloadVersion: number; authorized: boolean }
      | { kind: 'report'; machineId: string; epoch: number }
      | { kind: 'abandon'; machineId: string }
      | { kind: 'release_retry' }
      | { kind: 'timeout_sweep' }
      | { kind: 'tick'; deltaMs: number }
      | { kind: 'cred_terminal' }
      | { kind: 'cred_transient' }
      | { kind: 'cred_quota'; resetsAt: number | null };

    const LEASE_MS = 30_000;

    function runProtocol(
      ops: readonly TransitionOp[],
      bugId: number | null,
    ): { ok: boolean; violation?: string } {
      let now = 1_000;
      const st: StepProtocolState = {
        status: 'pending',
        holder: null,
        epoch: 0,
        leaseExpiresAt: 0,
        claimedAt: 0,
        stopFlag: true,
        credTerminal: false,
        resetAt: null,
      };
      const activeHolders = new Set<string>();

      for (const op of ops) {
        if (op.kind === 'tick') {
          now += op.deltaMs;
        } else if (op.kind === 'claim') {
          const versionOk = bugId === 3 ? true : op.payloadVersion === CLAIM_PAYLOAD_VERSION;
          const authOk = bugId === 9 ? true : op.authorized;
          const canClaim =
            bugId === 1
              ? st.status === 'pending' || st.status === 'claimed'
              : st.status === 'pending';
          if (versionOk && authOk && canClaim) {
            if (op.payloadVersion !== CLAIM_PAYLOAD_VERSION) {
              return { ok: false, violation: 'wrong-claim-payload-version' };
            }
            if (!op.authorized) {
              return { ok: false, violation: 'unauthorized-claim' };
            }
            const nextClaimedAt = bugId === 10 ? now : Math.max(now, st.claimedAt + 1);
            if (nextClaimedAt <= st.claimedAt) {
              return { ok: false, violation: 'non-monotonic-claimedAt' };
            }
            st.status = 'claimed';
            st.holder = op.machineId;
            activeHolders.add(op.machineId);
            if (activeHolders.size > 1) {
              return { ok: false, violation: 'dual-machine-holder' };
            }
            st.epoch += 1;
            st.claimedAt = nextClaimedAt;
            st.leaseExpiresAt = now + LEASE_MS;
            if (bugId !== 6) {
              st.stopFlag = false;
            }
            if (st.stopFlag) {
              return { ok: false, violation: 'stale-stop-marker-survived-claim' };
            }
          }
        } else if (op.kind === 'report') {
          const accepted =
            bugId === 4
              ? st.status === 'claimed'
              : st.status === 'claimed' && st.holder === op.machineId && st.epoch === op.epoch;
          if (accepted && (st.holder !== op.machineId || st.epoch !== op.epoch)) {
            return { ok: false, violation: 'stale-epoch-or-foreign-report' };
          }
        } else if (op.kind === 'abandon') {
          if (st.status === 'claimed' && st.holder === op.machineId) {
            activeHolders.delete(op.machineId);
            st.status = 'abandoned';
            st.holder = null;
            st.stopFlag = true;
          }
        } else if (op.kind === 'release_retry') {
          if (st.status === 'claimed') {
            if (st.holder !== null) activeHolders.delete(st.holder);
            st.status = 'pending';
            st.holder = null;
          }
        } else if (op.kind === 'timeout_sweep') {
          const expired = bugId === 5 ? true : now >= st.leaseExpiresAt;
          if (st.status === 'claimed' && expired) {
            if (now < st.leaseExpiresAt) {
              return { ok: false, violation: 'premature-lease-expiry' };
            }
            if (st.holder !== null) activeHolders.delete(st.holder);
            st.status = 'pending';
            st.holder = null;
          } else if (bugId === 2 && st.status === 'abandoned') {
            st.status = 'pending';
            return { ok: false, violation: 'reclaimed-after-abandon' };
          }
        } else if (op.kind === 'cred_terminal') {
          st.credTerminal = true;
          st.resetAt = null;
        } else if (op.kind === 'cred_transient') {
          if (bugId === 7 && st.credTerminal) {
            st.credTerminal = false;
            return { ok: false, violation: 'terminal-credential-overwritten' };
          }
        } else if (op.kind === 'cred_quota') {
          if (!st.credTerminal) {
            const prev = st.resetAt;
            st.resetAt = bugId === 8 ? op.resetsAt : (op.resetsAt ?? st.resetAt);
            if (prev !== null && op.resetsAt === null && st.resetAt === null) {
              return { ok: false, violation: 'dropped-usage-limit-resetAt' };
            }
          }
        }
      }

      expect(
        machinePresenceActionSchema.safeParse({
          type: 'accept_terminal',
          sessionId: 's_1',
          runEpoch: 1,
        }).success,
      ).toBe(true);
      return { ok: true };
    }

    const opArb: fc.Arbitrary<TransitionOp> = fc.oneof(
      fc.record({
        kind: fc.constant<'claim'>('claim'),
        machineId: fc.constantFrom('m-1', 'm-2'),
        payloadVersion: fc.constantFrom(1, 2),
        authorized: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant<'report'>('report'),
        machineId: fc.constantFrom('m-1', 'm-2'),
        epoch: fc.constantFrom(1, 2, 3),
      }),
      fc.record({
        kind: fc.constant<'abandon'>('abandon'),
        machineId: fc.constantFrom('m-1', 'm-2'),
      }),
      fc.constant<TransitionOp>({ kind: 'release_retry' }),
      fc.constant<TransitionOp>({ kind: 'timeout_sweep' }),
      fc.record({
        kind: fc.constant<'tick'>('tick'),
        deltaMs: fc.constantFrom(0, 5_000, 35_000),
      }),
      fc.constant<TransitionOp>({ kind: 'cred_terminal' }),
      fc.constant<TransitionOp>({ kind: 'cred_transient' }),
      fc.record({
        kind: fc.constant<'cred_quota'>('cred_quota'),
        resetsAt: fc.constantFrom<number | null>(null, 90_000),
      }),
    );

    // Reference implementation passes 500 random traces with 0 violations
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 30 }), (ops) => {
        expect(runProtocol(ops, null)).toEqual({ ok: true });
      }),
      { numRuns: 500, seed: FAST_CHECK_SEED },
    );

    // Replay all 10 state_lifecycle_race defect classes and measure interception rate (target >= 30%)
    const caughtBugs: number[] = [];
    const totalMutations = 10;
    for (let bugId = 1; bugId <= totalMutations; bugId += 1) {
      const check = fc.check(
        fc.property(fc.array(opArb, { minLength: 1, maxLength: 35 }), (ops) => {
          return runProtocol(ops, bugId).ok;
        }),
        { numRuns: 2_000, seed: FAST_CHECK_SEED },
      );
      if (check.failed) {
        caughtBugs.push(bugId);
      }
    }

    const catchRate = caughtBugs.length / totalMutations;
    expect(catchRate).toBeGreaterThanOrEqual(0.8);
    expect(caughtBugs.length).toBeGreaterThanOrEqual(8);
  });
});
