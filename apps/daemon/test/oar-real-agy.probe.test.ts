import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ControlOutcome, Runtime, Session } from '@botiverse/oar';
import { antigravityRuntime } from '@botiverse/oar';
import type {
  MachineOarSessionStatusBody,
  StreamAppendRequest,
  StreamAppendResponse,
  StreamRecordInput,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  createBotiverseAntigravityClient,
  type OarWorkerRunInput,
  runOarWorkerSession,
} from '../src/runtime/oar/worker-adapter.js';
import type { WorkerPersistedState } from '../src/runtime/oar/worker-lifecycle.js';

// Opt-in only: the real agy CLI consumes quota and needs local auth. The
// default suite collects this file but never invokes the runtime.
const REAL_AGY = process.env.CAIRN_REAL_AGY === '1' || process.env.REAL_AGY === '1';
const PROBE_PROMPT = 'Reply with exactly AGY_OAR_PROBE_OK and do not edit any files.';
const ABORT_PROMPT =
  'Write a very long detailed numbered essay about distributed systems. Start immediately, keep writing, do not use tools, and do not stop early.';
const EPOCH_1_PROMPT = 'Reply with exactly AGY_OAR_EPOCH1_OK and do not edit any files.';
const EPOCH_2_PROMPT = 'Reply with exactly AGY_OAR_EPOCH2_OK and do not edit any files.';
const HOSTTOOLS_PROMPT =
  'Use the probe_echo tool exactly once with text "agy", then reply with only its result. Do not edit any files.';
const SESSION_ID = 'oar-real-agy-probe-session';
const ABORT_SESSION_ID = 'oar-real-agy-abort-probe-session';
const EPOCH_SESSION_ID = 'oar-real-agy-epoch-probe-session';
// Short on purpose: the host-tools socket name embeds this id and a Unix
// socket path must stay under the kernel's 108-byte sun_path limit.
const HOSTTOOLS_SESSION_ID = 'agy-ht-probe-session';
const RUN_EPOCH = 1;
const PROBE_TIMEOUT_MS = 180_000;

function payloadOf(record: StreamRecordInput): Record<string, unknown> {
  return (record.payload ?? {}) as Record<string, unknown>;
}

function stringField(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' ? value : undefined;
}

function numberField(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key];
  return typeof value === 'number' ? value : undefined;
}

function redacted(message: string): string {
  return message
    .replace(
      /(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|[A-Za-z0-9_-]{32,})/gu,
      '[REDACTED]',
    )
    .slice(0, 600);
}

function appendAck(input: StreamAppendRequest): StreamAppendResponse {
  return {
    sessionId: input.sessionId,
    runEpoch: input.runEpoch,
    accepted: input.records.length,
    duplicates: 0,
    lastGlobalSeq: input.records.at(-1)?.oarSeq ?? 0,
  };
}

/**
 * Server-side `(runEpoch, oarSeq) -> globalSeq` mapping the append endpoint owns.
 * Records never carry globalSeq on the wire; the endpoint stamps one per
 * accepted record and answers with the durable watermark the worker acks.
 */
interface EpochAppendSim {
  readonly append: (input: StreamAppendRequest) => Promise<StreamAppendResponse>;
  recordsForEpoch(epoch: number): readonly StreamRecordInput[];
  duplicates(): readonly string[];
  assignedCount(): number;
  lastGlobalSeq(): number;
}

function createEpochAppendSim(): EpochAppendSim {
  const epochRecords = new Map<number, StreamRecordInput[]>();
  const seenKeys = new Set<string>();
  const duplicateKeys: string[] = [];
  let nextGlobalSeq = 1;
  return {
    async append(input) {
      const records = [...(epochRecords.get(input.runEpoch) ?? [])];
      for (const record of input.records) {
        const key = `${input.runEpoch}:${record.oarSeq}`;
        if (seenKeys.has(key)) duplicateKeys.push(key);
        else {
          seenKeys.add(key);
          records.push(record);
        }
      }
      epochRecords.set(input.runEpoch, records);
      const lastGlobalSeq = nextGlobalSeq + input.records.length - 1;
      nextGlobalSeq += input.records.length;
      return {
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq,
      };
    },
    recordsForEpoch: (epoch) => epochRecords.get(epoch) ?? [],
    duplicates: () => duplicateKeys,
    assignedCount: () => nextGlobalSeq - 1,
    lastGlobalSeq: () => nextGlobalSeq - 1,
  };
}

/** Live processes whose working directory is exactly `directory` (orphans hold the scratch dir). */
function countProcessesWithCwd(directory: string): number {
  let count = 0;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      const cwd = readlinkSync(`/proc/${entry}/cwd`).replace(/ \(deleted\)$/, '');
      if (cwd === directory) count += 1;
    } catch {
      // The process exited or is not ours; it cannot hold the scratch dir.
    }
  }
  return count;
}

/** Live processes whose argv still references `text` (a lingering bridge socket path, for example). */
function countProcessesWithCmdlineContaining(text: string): number {
  let count = 0;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      if (readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').includes(text)) count += 1;
    } catch {
      // The process exited or is not ours.
    }
  }
  return count;
}

async function waitForProbeCondition(
  label: string,
  timeoutMs: number,
  predicate: () => boolean,
  stateDescription: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
  throw new Error(`${label} not observed within ${timeoutMs}ms; observed: ${stateDescription()}`);
}

function indexOfRecord(
  records: readonly StreamRecordInput[],
  predicate: (record: StreamRecordInput) => boolean,
): number {
  return records.findIndex(predicate);
}

function recordKindCounts(records: readonly StreamRecordInput[]): Record<string, number> {
  return records.reduce<Record<string, number>>((counts, record) => {
    counts[record.kind] = (counts[record.kind] ?? 0) + 1;
    return counts;
  }, {});
}

function sourceSeqsOf(records: readonly StreamRecordInput[]): number[] {
  const sourceSeqs = records
    .map((record) => numberField(payloadOf(record), 'sourceSeq'))
    .filter((seq): seq is number => seq !== undefined);
  expect(sourceSeqs.length, 'every mapped record carries its runtime sourceSeq').toBe(
    records.length,
  );
  return sourceSeqs;
}

describe.skipIf(!REAL_AGY)('real antigravity OAR worker session (opt-in)', () => {
  test('probes installation, opens through the adapter, prompts, appends ordered records, completes, and disposes', {
    timeout: PROBE_TIMEOUT_MS,
  }, async () => {
    const installation = await antigravityRuntime.installation();
    expect(installation.kind, `installation probe returned ${JSON.stringify(installation)}`).toBe(
      'available',
    );
    if (installation.kind !== 'available') return;

    const scratch = makeTestTempDir('cairn-real-agy-probe-');
    try {
      let nativeSessionId: string | null = null;
      let disposeCalls = 0;
      const promptOutcomes: string[] = [];

      // Keep the real runtime behind createBotiverseAntigravityClient, but
      // observe the exact prompt outcome and dispose count the adapter causes.
      const runtime: Pick<Runtime, 'installation' | 'session'> = {
        installation: (options) => antigravityRuntime.installation(options),
        session: async (target, options, context) => {
          const session = await antigravityRuntime.session(target, options, context);
          nativeSessionId = session.id;
          return new Proxy(session, {
            get(inner, property) {
              if (property === 'dispose') {
                return async () => {
                  disposeCalls += 1;
                  await inner.dispose();
                };
              }
              if (property === 'prompt') {
                return async (...args: Parameters<Session['prompt']>) => {
                  const outcome = await inner.prompt(...args);
                  promptOutcomes.push(outcome.kind);
                  return outcome;
                };
              }
              const value = Reflect.get(inner, property);
              return typeof value === 'function' ? value.bind(inner) : value;
            },
          });
        },
      };

      const client = createBotiverseAntigravityClient(runtime);
      const input: OarWorkerRunInput = {
        sessionId: SESSION_ID,
        runEpoch: RUN_EPOCH,
        prompt: PROBE_PROMPT,
        cwd: scratch,
        clientMessageId: 'real-agy-probe-client',
      };
      const appends: StreamAppendRequest[] = [];
      const statuses: MachineOarSessionStatusBody[] = [];

      const result = await runOarWorkerSession(input, {
        createClient: () => client,
        append: async (request) => {
          appends.push(request);
          return appendAck(request);
        },
        reportStatus: async (status) => {
          statuses.push(status);
          return {};
        },
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
      });

      const records = appends.flatMap((append) => append.records);
      if (nativeSessionId === null) {
        throw new Error('the adapter never opened a real antigravity runtime session');
      }
      const runtimeSessionId = nativeSessionId;

      if (result.status !== 'completed') {
        throw new Error(
          `the real AGY probe did not complete: ${redacted(
            result.error ?? 'no error reported',
          )} (statuses=${statuses.map((entry) => entry.status).join(',')}, records=${records.length})`,
        );
      }

      // Every batch belongs to this session and epoch, and the pump assigned
      // one contiguous, non-reordering oarSeq to the mapped records.
      expect(appends.length).toBeGreaterThan(0);
      for (const append of appends) {
        expect(append.sessionId).toBe(SESSION_ID);
        expect(append.runEpoch).toBe(RUN_EPOCH);
        expect(append.records.length).toBeGreaterThan(0);
      }
      expect(records.length).toBeGreaterThan(0);
      expect(records.map((record) => record.oarSeq)).toEqual(records.map((_, index) => index));

      // Records stay ordered by the runtime sequence they were mapped from.
      const sourceSeqs = sourceSeqsOf(records);
      expect(sourceSeqs).toEqual([...sourceSeqs].sort((left, right) => left - right));
      expect(
        records.every((record) => payloadOf(record).runtimeSessionId === runtimeSessionId),
      ).toBe(true);

      const indexOf = (predicate: (record: StreamRecordInput) => boolean): number =>
        indexOfRecord(records, predicate);
      const openRequested = indexOf(
        (record) => record.kind === 'lifecycle' && payloadOf(record).event === 'open_requested',
      );
      const opened = indexOf(
        (record) => record.kind === 'lifecycle' && payloadOf(record).event === 'opened',
      );
      const promptIndex = indexOf(
        (record) => record.kind === 'user' && payloadOf(record).control === 'prompt',
      );
      const acceptedIndex = indexOf(
        (record) => record.kind === 'lifecycle' && payloadOf(record).event === 'control_accepted',
      );
      const terminalIndex = indexOf(
        (record) => record.kind === 'lifecycle' && payloadOf(record).event === 'turn_ended',
      );

      expect(openRequested).toBeGreaterThanOrEqual(0);
      expect(opened).toBeGreaterThan(openRequested);
      expect(promptIndex).toBeGreaterThan(opened);
      expect(acceptedIndex).toBeGreaterThan(promptIndex);
      expect(terminalIndex).toBeGreaterThan(acceptedIndex);

      expect(payloadOf(records[promptIndex]!)).toMatchObject({
        control: 'prompt',
        input: PROBE_PROMPT,
      });
      expect(payloadOf(records[terminalIndex]!)).toMatchObject({
        event: 'turn_ended',
        outcome: 'completed',
      });

      const assistantText = records
        .filter((record) => record.kind === 'assistant')
        .map((record) => stringField(payloadOf(record), 'text') ?? '')
        .join('');
      expect(assistantText).toContain('AGY_OAR_PROBE_OK');

      // Exact adapter behavior: the prompt is accepted once, active carries
      // the native session id, and the terminal status omits it.
      expect(promptOutcomes).toEqual(['accepted']);
      expect(statuses).toEqual([
        { sessionId: SESSION_ID, status: 'active', runtimeSessionId },
        { sessionId: SESSION_ID, status: 'completed' },
      ]);
      expect(result.runtimeSessionId).toBe(runtimeSessionId);
      expect(result.error).toBeUndefined();
      expect(result.unackedRecords).toEqual([]);
      expect(disposeCalls).toBe(1);

      // The harmless prompt ran in an empty scratch cwd and edited nothing.
      expect(readdirSync(scratch)).toEqual([]);

      console.log(
        JSON.stringify({
          probe: 'real-agy-oar-worker',
          installation: installation.kind,
          result: result.status,
          runtimeSessionIdPresent: result.runtimeSessionId !== null,
          runtimeSessionIdMatches: result.runtimeSessionId === runtimeSessionId,
          statuses: statuses.map((entry) => entry.status),
          promptOutcomes,
          disposeCalls,
          recordCount: records.length,
          recordKinds: recordKindCounts(records),
          assistantProbeTextSeen: assistantText.includes('AGY_OAR_PROBE_OK'),
          terminalCompleted: terminalIndex >= 0,
        }),
      );
    } finally {
      releaseTestTempDir(scratch);
    }
  });

  test('aborts an active slow prompt through the OAR session abort path and leaves zero orphan processes', {
    timeout: PROBE_TIMEOUT_MS,
  }, async () => {
    const installation = await antigravityRuntime.installation();
    expect(installation.kind, `installation probe returned ${JSON.stringify(installation)}`).toBe(
      'available',
    );
    if (installation.kind !== 'available') return;

    const scratch = makeTestTempDir('cairn-real-agy-abort-');
    try {
      // A plain `let` would stay narrowed to `null` for TS (closure assignment);
      // a box keeps the declared type honest for the abort call.
      const captured: { session: Session | null } = { session: null };
      let abortOutcome: ControlOutcome | null = null;
      let disposeCalls = 0;
      const promptOutcomes: string[] = [];

      const runtime: Pick<Runtime, 'installation' | 'session'> = {
        installation: (options) => antigravityRuntime.installation(options),
        session: async (target, options, context) => {
          const session = await antigravityRuntime.session(target, options, context);
          captured.session = session;
          return new Proxy(session, {
            get(inner, property) {
              if (property === 'dispose') {
                return async () => {
                  disposeCalls += 1;
                  await inner.dispose();
                };
              }
              if (property === 'prompt') {
                return async (...args: Parameters<Session['prompt']>) => {
                  const outcome = await inner.prompt(...args);
                  promptOutcomes.push(outcome.kind);
                  return outcome;
                };
              }
              const value = Reflect.get(inner, property);
              return typeof value === 'function' ? value.bind(inner) : value;
            },
          });
        },
      };

      const client = createBotiverseAntigravityClient(runtime);
      const input: OarWorkerRunInput = {
        sessionId: ABORT_SESSION_ID,
        runEpoch: RUN_EPOCH,
        prompt: ABORT_PROMPT,
        cwd: scratch,
        clientMessageId: 'real-agy-abort-probe-client',
      };
      const appends: StreamAppendRequest[] = [];
      const statuses: MachineOarSessionStatusBody[] = [];

      const run = runOarWorkerSession(input, {
        createClient: () => client,
        append: async (request) => {
          appends.push(request);
          return appendAck(request);
        },
        reportStatus: async (status) => {
          statuses.push(status);
          return {};
        },
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
      });

      // Abort only once the turn is genuinely streaming. The raw record stream
      // has no `turn_started` record for prompts (that is a derived events()
      // view fact); assistant text or usage records are the honest signal.
      const records = () => appends.flatMap((append) => append.records);
      const turnRunning = () =>
        records().some((record) => record.kind === 'assistant' || record.kind === 'usage');
      await waitForProbeCondition(
        'the real AGY turn streaming signal (assistant text or usage record)',
        60_000,
        turnRunning,
        () =>
          `statuses=${statuses.map((entry) => entry.status).join(',')} records=${records().length} kinds=${JSON.stringify(recordKindCounts(records()))}`,
      );
      if (captured.session === null) {
        throw new Error('the adapter never exposed the real antigravity session for abort');
      }
      abortOutcome = await captured.session.abort();
      const result = await run;

      const stream = records();
      const abortRequested = indexOfRecord(
        stream,
        (record) => record.kind === 'lifecycle' && payloadOf(record).event === 'abort_requested',
      );
      const abortAccepted = indexOfRecord(
        stream,
        (record) =>
          record.kind === 'lifecycle' &&
          payloadOf(record).event === 'control_accepted' &&
          abortRequested >= 0 &&
          payloadOf(record).requestId === payloadOf(stream[abortRequested]!).requestId,
      );
      const abortedTurn = indexOfRecord(
        stream,
        (record) =>
          record.kind === 'lifecycle' &&
          payloadOf(record).event === 'turn_ended' &&
          payloadOf(record).outcome === 'aborted',
      );

      expect(abortOutcome?.kind, 'abort() is accepted by the real runtime').toBe('accepted');
      expect(
        abortRequested,
        `abort_requested record present (statuses=${statuses.map((entry) => entry.status).join(',')})`,
      ).toBeGreaterThanOrEqual(0);
      expect(abortAccepted).toBeGreaterThan(abortRequested);
      expect(
        abortedTurn,
        `turn_ended outcome=aborted present after the accepted abort (error=${redacted(result.error ?? 'none')})`,
      ).toBeGreaterThan(abortAccepted);

      // Honest terminal behavior: the record stream shows outcome `aborted`
      // and the adapter reports the run failed with that cause, never completed.
      expect(result.status).toBe('failed');
      expect(result.error ?? '').toContain('abort');
      expect(statuses.at(-1)?.status).toBe('failed');
      expect(statuses[0]).toMatchObject({ sessionId: ABORT_SESSION_ID, status: 'active' });
      expect(result.runtimeSessionId).not.toBeNull();
      expect(result.unackedRecords).toEqual([]);
      expect(disposeCalls).toBe(1);

      // No orphan: the disposed session must leave no process holding the scratch cwd.
      expect(countProcessesWithCwd(scratch), 'no process keeps the scratch cwd after dispose').toBe(
        0,
      );

      console.log(
        JSON.stringify({
          probe: 'real-agy-oar-abort',
          result: result.status,
          error: result.error ? redacted(result.error) : undefined,
          statuses: statuses.map((entry) => entry.status),
          abortOutcome: abortOutcome?.kind,
          abortRequested: abortRequested >= 0,
          turnEndedAborted: abortedTurn >= 0,
          abortedRecordCount: abortedTurn >= 0 ? stream.length - abortedTurn : undefined,
          lifecycleEvents: stream
            .filter((record) => record.kind === 'lifecycle')
            .map((record) => stringField(payloadOf(record), 'event') ?? 'unknown'),
          recordCount: stream.length,
          recordKinds: recordKindCounts(stream),
          disposeCalls,
          orphanProcesses: 0,
        }),
      );
    } finally {
      releaseTestTempDir(scratch);
    }
  });

  test('dispose -> resume across epochs keeps nativeSessionId and strictly monotonic globalSeq without lost or duplicate frames', {
    timeout: PROBE_TIMEOUT_MS,
  }, async () => {
    const installation = await antigravityRuntime.installation();
    expect(installation.kind, `installation probe returned ${JSON.stringify(installation)}`).toBe(
      'available',
    );
    if (installation.kind !== 'available') return;

    const scratch = makeTestTempDir('cairn-real-agy-epoch-');
    try {
      const openedNativeIds: string[] = [];
      const reopenedIds: string[] = [];
      const persistedStates: WorkerPersistedState[] = [];
      let reopenCalls = 0;
      let coldDisposeCalls = 0;
      let resumedDisposeCalls = 0;
      const epoch1PromptOutcomes: string[] = [];
      const epoch2PromptOutcomes: string[] = [];

      const proxySession = (
        session: Session,
        counters: { promptOutcomes: string[]; onDispose: () => void },
      ): Session =>
        new Proxy(session, {
          get(inner, property) {
            if (property === 'dispose') {
              return async () => {
                counters.onDispose();
                await inner.dispose();
              };
            }
            if (property === 'prompt') {
              return async (...args: Parameters<Session['prompt']>) => {
                const outcome = await inner.prompt(...args);
                counters.promptOutcomes.push(outcome.kind);
                return outcome;
              };
            }
            const value = Reflect.get(inner, property);
            return typeof value === 'function' ? value.bind(inner) : value;
          },
        });

      const runtime: Pick<Runtime, 'installation' | 'session'> = {
        installation: (options) => antigravityRuntime.installation(options),
        session: async (target, options, context) => {
          const session = await antigravityRuntime.session(target, options, context);
          openedNativeIds.push(session.id);
          return proxySession(session, {
            promptOutcomes: epoch1PromptOutcomes,
            onDispose: () => {
              coldDisposeCalls += 1;
            },
          });
        },
      };

      const client = createBotiverseAntigravityClient(runtime);
      const sim = createEpochAppendSim();
      const statuses1: MachineOarSessionStatusBody[] = [];
      const statuses2: MachineOarSessionStatusBody[] = [];

      const result1 = await runOarWorkerSession(
        {
          sessionId: EPOCH_SESSION_ID,
          runEpoch: 1,
          prompt: EPOCH_1_PROMPT,
          cwd: scratch,
          clientMessageId: 'real-agy-epoch-probe-client-1',
        },
        {
          createClient: () => client,
          append: sim.append,
          reportStatus: async (status) => {
            statuses1.push(status);
            return {};
          },
          lifecycle: {
            persist: (state) => {
              persistedStates.push(state);
            },
          },
          retryBaseMs: 0,
          retryMaxMs: 0,
          sleep: async () => {},
        },
      );
      expect(result1.status, `epoch 1 run: ${redacted(result1.error ?? 'no error')}`).toBe(
        'completed',
      );
      expect(statuses1).toEqual([
        {
          sessionId: EPOCH_SESSION_ID,
          status: 'active',
          runtimeSessionId: result1.runtimeSessionId,
        },
        { sessionId: EPOCH_SESSION_ID, status: 'completed' },
      ]);
      expect(epoch1PromptOutcomes).toEqual(['accepted']);

      const persisted = persistedStates.at(-1);
      expect(persisted, 'the epoch-1 worker persisted a durable snapshot').toBeDefined();
      if (persisted === undefined) return;
      // The run ends drained: dispose happened on the stream and ids survived it.
      expect(persisted.phase).toBe('disposed');
      expect(persisted.runEpoch).toBe(1);
      expect(persisted.nativeSessionId).toBe(result1.runtimeSessionId);
      expect(persisted.cleanupPending).toBe(false);

      const epoch1Records = sim.recordsForEpoch(1);
      const epoch1OarSeqs = epoch1Records.map((record) => record.oarSeq);
      expect(epoch1OarSeqs.length).toBeGreaterThan(0);
      expect(epoch1OarSeqs).toEqual(epoch1OarSeqs.map((_, index) => index));
      expect(epoch1OarSeqs.length).toBe(persisted.nextOarSeq);
      expect(sim.lastGlobalSeq()).toBe(persisted.lastAckedGlobalSeq);
      const epoch1Text = epoch1Records
        .filter((record) => record.kind === 'assistant')
        .map((record) => stringField(payloadOf(record), 'text') ?? '')
        .join('');
      expect(epoch1Text).toContain('AGY_OAR_EPOCH1_OK');

      const result2 = await runOarWorkerSession(
        {
          sessionId: EPOCH_SESSION_ID,
          runEpoch: 2,
          prompt: EPOCH_2_PROMPT,
          cwd: scratch,
          clientMessageId: 'real-agy-epoch-probe-client-2',
        },
        {
          createClient: () => client,
          append: sim.append,
          reportStatus: async (status) => {
            statuses2.push(status);
            return {};
          },
          lifecycle: {
            persistedState: persisted,
            reopenSession: async (nativeSessionId) => {
              reopenCalls += 1;
              const reopenInstallation = await antigravityRuntime.installation();
              if (reopenInstallation.kind !== 'available') {
                throw new Error(
                  `antigravity became unavailable across epochs: ${reopenInstallation.kind}`,
                );
              }
              const resumed = await antigravityRuntime.session(reopenInstallation, {
                cwd: scratch,
                resume: nativeSessionId,
              });
              reopenedIds.push(resumed.id);
              return proxySession(resumed, {
                promptOutcomes: epoch2PromptOutcomes,
                onDispose: () => {
                  resumedDisposeCalls += 1;
                },
              });
            },
          },
          retryBaseMs: 0,
          retryMaxMs: 0,
          sleep: async () => {},
        },
      );

      expect(reopenCalls).toBe(1);
      expect(reopenedIds).toEqual([persisted.nativeSessionId]);
      expect(result2.status, `epoch 2 run: ${redacted(result2.error ?? 'no error')}`).toBe(
        'completed',
      );
      expect(result2.runtimeSessionId).toBe(persisted.nativeSessionId);
      expect(statuses2).toEqual([
        {
          sessionId: EPOCH_SESSION_ID,
          status: 'active',
          runtimeSessionId: persisted.nativeSessionId,
        },
        { sessionId: EPOCH_SESSION_ID, status: 'completed' },
      ]);
      expect(epoch2PromptOutcomes).toEqual(['accepted']);

      const epoch2Records = sim.recordsForEpoch(2);
      const epoch2OarSeqs = epoch2Records.map((record) => record.oarSeq);
      expect(epoch2OarSeqs.length).toBeGreaterThan(0);
      // The resumed epoch streams its own conversation from oarSeq 0 again;
      // `(runEpoch, oarSeq)` stays the durable cursor, globalSeq keeps rising.
      expect(epoch2OarSeqs).toEqual(epoch2OarSeqs.map((_, index) => index));
      const epoch2Text = epoch2Records
        .filter((record) => record.kind === 'assistant')
        .map((record) => stringField(payloadOf(record), 'text') ?? '')
        .join('');
      expect(epoch2Text).toContain('AGY_OAR_EPOCH2_OK');
      expect(
        epoch2Records.every(
          (record) => payloadOf(record).runtimeSessionId === persisted.nativeSessionId,
        ),
      ).toBe(true);

      // Zero lost, zero duplicated frames across epochs 1 -> 2.
      expect(sim.duplicates()).toEqual([]);
      expect(sim.assignedCount()).toBe(epoch1Records.length + epoch2Records.length);
      // Every epoch-2 record sits strictly above every epoch-1 record in globalSeq.
      expect(persisted.lastAckedGlobalSeq).toBe(epoch1Records.length);
      expect(sim.lastGlobalSeq()).toBe(epoch1Records.length + epoch2Records.length);
      expect(sourceSeqsOf(epoch1Records)).toEqual(
        [...sourceSeqsOf(epoch1Records)].sort((left, right) => left - right),
      );
      expect(sourceSeqsOf(epoch2Records)).toEqual(
        [...sourceSeqsOf(epoch2Records)].sort((left, right) => left - right),
      );

      // Both runs drained: the resumed native session and both cold opens are gone.
      expect(resumedDisposeCalls).toBe(1);
      expect(coldDisposeCalls).toBe(2);
      expect(countProcessesWithCwd(scratch)).toBe(0);

      console.log(
        JSON.stringify({
          probe: 'real-agy-oar-epoch-resume',
          nativeSessionIdPreserved: result2.runtimeSessionId === persisted.nativeSessionId,
          statuses: [
            statuses1.map((entry) => entry.status),
            statuses2.map((entry) => entry.status),
          ],
          epoch1Records: epoch1Records.length,
          epoch2Records: epoch2Records.length,
          epoch1OarSeqContiguous: true,
          epoch2OarSeqContiguous: true,
          globalSeqSpan: sim.lastGlobalSeq(),
          duplicates: sim.duplicates().length,
          reopenCalls,
          resumedDisposeCalls,
          coldDisposeCalls,
          orphanProcesses: 0,
        }),
      );
    } finally {
      releaseTestTempDir(scratch);
    }
  });

  test('calls a real credential-free stdio mcp-bridge host tool inside the live AGY session', {
    timeout: PROBE_TIMEOUT_MS,
  }, async () => {
    const installation = await antigravityRuntime.installation();
    expect(installation.kind, `installation probe returned ${JSON.stringify(installation)}`).toBe(
      'available',
    );
    if (installation.kind !== 'available') return;

    const scratch = makeTestTempDir('cairn-agy-ht-');
    try {
      const toolTextsSeen: string[] = [];
      const capturedOpenOptions: unknown[] = [];
      let disposeCalls = 0;
      const promptOutcomes: string[] = [];

      const runtime: Pick<Runtime, 'installation' | 'session'> = {
        installation: (options) => antigravityRuntime.installation(options),
        session: async (target, options, context) => {
          capturedOpenOptions.push(options);
          const session = await antigravityRuntime.session(target, options, context);
          return new Proxy(session, {
            get(inner, property) {
              if (property === 'dispose') {
                return async () => {
                  disposeCalls += 1;
                  await inner.dispose();
                };
              }
              if (property === 'prompt') {
                return async (...args: Parameters<Session['prompt']>) => {
                  const outcome = await inner.prompt(...args);
                  promptOutcomes.push(outcome.kind);
                  return outcome;
                };
              }
              const value = Reflect.get(inner, property);
              return typeof value === 'function' ? value.bind(inner) : value;
            },
          });
        },
      };

      const client = createBotiverseAntigravityClient(runtime);
      const input: OarWorkerRunInput = {
        sessionId: HOSTTOOLS_SESSION_ID,
        runEpoch: RUN_EPOCH,
        prompt: HOSTTOOLS_PROMPT,
        cwd: scratch,
        clientMessageId: 'real-agy-hosttools-probe-client',
      };
      const appends: StreamAppendRequest[] = [];
      const statuses: MachineOarSessionStatusBody[] = [];

      const result = await runOarWorkerSession(input, {
        createClient: () => client,
        append: async (request) => {
          appends.push(request);
          return appendAck(request);
        },
        reportStatus: async (status) => {
          statuses.push(status);
          return {};
        },
        hostToolsBridge: {
          directory: scratch,
          tools: [
            {
              name: 'probe_echo',
              description: 'Echo probe input',
              inputSchema: {
                type: 'object',
                properties: { text: { type: 'string' } },
                required: ['text'],
                additionalProperties: false,
              },
              invoke: (args) => {
                toolTextsSeen.push(String(args.text ?? ''));
                return `echo:${String(args.text ?? '')}`;
              },
            },
          ],
          // The runtime spawns the real daemon CLI entry exactly as production
          // does; tsx and the CLI path are routing facts, not credentials.
          runnerCommand: process.execPath,
          runnerArgs: [
            '--import',
            fileURLToPath(import.meta.resolve('tsx')),
            fileURLToPath(new URL('../src/cli.ts', import.meta.url)),
            'mcp-bridge',
          ],
        },
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
      });

      if (result.status !== 'completed') {
        throw new Error(
          `the real AGY HostTools probe did not complete: ${redacted(
            result.error ?? 'no error reported',
          )} (statuses=${statuses.map((entry) => entry.status).join(',')}, toolTextsSeen=${JSON.stringify(toolTextsSeen)})`,
        );
      }

      const records = appends.flatMap((append) => append.records);
      const assistantText = records
        .filter((record) => record.kind === 'assistant')
        .map((record) => stringField(payloadOf(record), 'text') ?? '')
        .join('');
      expect(assistantText).toContain('echo:agy');
      // The strongest honest signal: the real model's call crossed the runtime,
      // the spawned stdio bridge, the 0600 socket, and reached our tool handler.
      expect(toolTextsSeen).toEqual(['agy']);
      const toolRecords = records.filter((record) => record.kind === 'tool');
      const toolStarted = toolRecords.find((record) => payloadOf(record).stage === 'started');
      const toolEnded = toolRecords.find((record) => payloadOf(record).stage === 'ended');
      // The runtime names MCP tools `mcp_<server>_<tool>`; the started record
      // carries the name and input, the ended one the content, linked by callId.
      expect(
        toolStarted !== undefined &&
          String(payloadOf(toolStarted).tool ?? '').includes('probe_echo'),
        `a started tool record names probe_echo (tool records=${JSON.stringify(
          toolRecords.map((record) => record.payload),
        ).slice(0, 600)})`,
      ).toBe(true);
      expect(
        toolEnded !== undefined &&
          JSON.stringify(payloadOf(toolEnded).content ?? []).includes('echo:agy'),
        `the ended tool record carries the echo content (ended=${JSON.stringify(
          toolEnded?.payload ?? null,
        ).slice(0, 300)})`,
      ).toBe(true);
      expect(
        toolStarted !== undefined &&
          toolEnded !== undefined &&
          payloadOf(toolStarted).callId === payloadOf(toolEnded).callId,
        'the started and ended tool records share one callId',
      ).toBe(true);

      // The MCP config the runtime received carries routing facts only.
      expect(capturedOpenOptions.length).toBe(1);
      const openOptions = capturedOpenOptions[0] as { mcpServers?: readonly unknown[] };
      expect(openOptions.mcpServers?.length).toBe(1);
      const entry = openOptions.mcpServers?.[0] as Record<string, unknown>;
      expect(Object.keys(entry).every((key) => ['name', 'command', 'args'].includes(key))).toBe(
        true,
      );
      expect(entry.command).toBe(process.execPath);
      const args = (entry.args ?? []) as readonly string[];
      expect(args).toContain('mcp-bridge');
      expect(args.at(-2)).toBe('--socket');
      const socketPath = args.at(-1) ?? '';
      expect(socketPath.startsWith(`${scratch}/`)).toBe(true);
      expect(JSON.stringify(entry).toLowerCase()).not.toContain('bearer');
      expect(JSON.stringify(entry).toLowerCase()).not.toContain('sk-');

      expect(promptOutcomes).toEqual(['accepted']);
      expect(statuses).toEqual([
        {
          sessionId: HOSTTOOLS_SESSION_ID,
          status: 'active',
          runtimeSessionId: result.runtimeSessionId,
        },
        { sessionId: HOSTTOOLS_SESSION_ID, status: 'completed' },
      ]);
      expect(disposeCalls).toBe(1);

      // The bridge closed: no socket file left and no process still references
      // the scratch dir (the spawned bridge exits once agy closes its stdio).
      expect(readdirSync(scratch)).toEqual([]);
      expect(countProcessesWithCwd(scratch)).toBe(0);
      expect(countProcessesWithCmdlineContaining(scratch)).toBe(0);

      console.log(
        JSON.stringify({
          probe: 'real-agy-oar-hosttools-stdio-bridge',
          result: result.status,
          statuses: statuses.map((entry) => entry.status),
          assistantEchoSeen: assistantText.includes('echo:agy'),
          toolTextsSeen,
          toolRecordCount: records.filter((record) => record.kind === 'tool').length,
          recordCount: records.length,
          recordKinds: recordKindCounts(records),
          mcpConfigKeys: Object.keys(entry),
          socketInsideScratch: socketPath.startsWith(`${scratch}/`),
          disposeCalls,
          orphanProcesses: 0,
        }),
      );
    } finally {
      releaseTestTempDir(scratch);
    }
  });
});
