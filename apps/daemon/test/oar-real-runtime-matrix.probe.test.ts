import { readdirSync, readlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  HarnessRuntime,
  MachineOarSessionStatusBody,
  MachineOarWorkerEvent,
  StreamAppendRequest,
  StreamAppendResponse,
  StreamRecordInput,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { buildOarWorkerRuntime } from '../src/cli.js';
import type { HostToolDefinition } from '../src/runtime/oar/mcp.js';
import {
  createOarWorkerStreamEventHandler,
  OarWorkerSessionDispatcher,
} from '../src/runtime/oar/worker-stream.js';

/**
 * Opt-in real-runtime probe matrix (Gate 1: claude, pi, antigravity, devin)
 * driven through the product `buildOarWorkerRuntime` + `OarWorkerSessionDispatcher`
 * path against an in-process fake machine API.
 *
 * Enable individual runtimes with `REAL_CLAUDE=1`, `REAL_PI=1`, `REAL_AGY=1`,
 * `REAL_DEVIN=1` (or `CAIRN_REAL_*=1` / `CAIRN_REAL_MATRIX=1`).
 */
export const MATRIX_RUNTIMES = ['claude', 'pi', 'antigravity', 'devin'] as const;
export type MatrixRuntime = (typeof MATRIX_RUNTIMES)[number];

const CLI_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), '../src/cli.ts');
const PROBE_TIMEOUT_MS = 180_000;
const ASK_USER_HOLD_MS = Number(process.env.CAIRN_REAL_ASK_USER_HOLD_MS ?? 180_000);
const ASK_USER_TIMEOUT_MS = ASK_USER_HOLD_MS + 180_000;
const ABORT_DEADLINE_MS = 10_000;

function isRuntimeEnabled(runtime: MatrixRuntime): boolean {
  if (process.env.CAIRN_REAL_MATRIX === '1' || process.env.REAL_MATRIX === '1') return true;
  switch (runtime) {
    case 'claude':
      return process.env.REAL_CLAUDE === '1' || process.env.CAIRN_REAL_CLAUDE === '1';
    case 'pi':
      return process.env.REAL_PI === '1' || process.env.CAIRN_REAL_PI === '1';
    case 'antigravity':
      return process.env.REAL_AGY === '1' || process.env.CAIRN_REAL_AGY === '1';
    case 'devin':
      return process.env.REAL_DEVIN === '1' || process.env.CAIRN_REAL_DEVIN === '1';
  }
}

interface FakeMachineApi {
  readonly appends: StreamAppendRequest[];
  readonly statuses: MachineOarSessionStatusBody[];
  readonly duplicateKeys: string[];
  readonly errors: unknown[];
  append(input: StreamAppendRequest): Promise<StreamAppendResponse>;
  reportStatus(body: MachineOarSessionStatusBody): Promise<Record<string, never>>;
  allRecords(): readonly StreamRecordInput[];
  recordsForEpoch(runEpoch: number): readonly StreamRecordInput[];
  lastStatus(): MachineOarSessionStatusBody | undefined;
  lastGlobalSeq(): number;
}

function createFakeMachineApi(): FakeMachineApi {
  const appends: StreamAppendRequest[] = [];
  const statuses: MachineOarSessionStatusBody[] = [];
  const duplicateKeys: string[] = [];
  const errors: unknown[] = [];
  const seenKeys = new Set<string>();
  const byEpoch = new Map<number, StreamRecordInput[]>();
  let nextGlobalSeq = 1;

  return {
    appends,
    statuses,
    duplicateKeys,
    errors,
    async append(input) {
      appends.push(input);
      const bucket = byEpoch.get(input.runEpoch) ?? [];
      for (const record of input.records) {
        const key = `${input.runEpoch}:${record.oarSeq}`;
        if (seenKeys.has(key)) duplicateKeys.push(key);
        else {
          seenKeys.add(key);
          bucket.push(record);
        }
      }
      byEpoch.set(input.runEpoch, bucket);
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
    async reportStatus(body) {
      statuses.push(body);
      return {};
    },
    allRecords: () => appends.flatMap((req) => req.records),
    recordsForEpoch: (runEpoch) => byEpoch.get(runEpoch) ?? [],
    lastStatus: () => statuses.at(-1),
    lastGlobalSeq: () => nextGlobalSeq - 1,
  };
}

function createMatrixHarness(options: {
  home: string;
  scratch: string;
  tools?: readonly HostToolDefinition[];
}) {
  const api = createFakeMachineApi();
  const worker = buildOarWorkerRuntime({
    home: options.home,
    tools: options.tools ?? [],
    runnerCommand: process.execPath,
    runnerArgs: ['--import', 'tsx', CLI_ENTRY, 'mcp-bridge'],
  });
  const dispatcher = new OarWorkerSessionDispatcher({
    append: (input) => api.append(input),
    reportStatus: (body) => api.reportStatus(body),
    runSession: (input, runOpts) => worker.runSession({ ...input, cwd: options.scratch }, runOpts),
    adapter: {
      ...worker.adapter,
      retryBaseMs: 0,
      retryMaxMs: 0,
      sleep: async () => {},
    },
    onError: (err) => {
      api.errors.push(err);
    },
  });
  const sendFrame = createOarWorkerStreamEventHandler({
    dispatcher,
    onError: (err) => {
      api.errors.push(err);
    },
  });
  return { api, worker, dispatcher, sendFrame };
}

async function waitForCondition(
  label: string,
  timeoutMs: number,
  predicate: () => boolean,
  describeState: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  }
  throw new Error(`${label} not met within ${timeoutMs}ms; state=${describeState()}`);
}

function countProcessesWithCwd(directory: string): number {
  let count = 0;
  try {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/u.test(entry)) continue;
      try {
        const cwd = readlinkSync(`/proc/${entry}/cwd`).replace(/ \(deleted\)$/, '');
        if (cwd === directory) count += 1;
      } catch {
        // Exited or owned by another user.
      }
    }
  } catch {
    // Non-Linux host.
  }
  return count;
}

function assistantTextOf(records: readonly StreamRecordInput[]): string {
  return records
    .filter((r) => r.kind === 'assistant')
    .map((r) => {
      const payload = (r.payload ?? {}) as Record<string, unknown>;
      return typeof payload.text === 'string'
        ? payload.text
        : typeof payload.content === 'string'
          ? payload.content
          : '';
    })
    .join('');
}

function findLeakedEnvKeys(text: string): string[] {
  const matches = text.match(/\b(?:CAIRN|OTEL)_[A-Z0-9_]+\b/gu) ?? [];
  return [...new Set(matches)];
}

describe('OAR runtime matrix probe harness contract (always-on)', () => {
  test('wires buildOarWorkerRuntime for all four matrix runtimes with host-tools bridge', () => {
    const home = makeTestTempDir('cairn-matrix-contract-');
    try {
      const worker = buildOarWorkerRuntime({
        home,
        tools: [
          {
            name: 'probe_echo',
            description: 'Echoes text back to the caller.',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
            },
            invoke: async (args) => `echo:${String(args.text ?? '')}`,
          },
        ],
        runnerCommand: process.execPath,
        runnerArgs: ['--import', 'tsx', CLI_ENTRY, 'mcp-bridge'],
      });

      for (const runtime of MATRIX_RUNTIMES) {
        const client = worker.adapter.createClient?.(runtime as HarnessRuntime);
        expect(client, `createClient(${runtime}) should return an OarRuntimeClient`).toBeDefined();
      }
      expect(worker.adapter.hostToolsBridge?.tools?.map((t) => t.name)).toContain('probe_echo');
    } finally {
      releaseTestTempDir(home);
    }
  });
});

for (const runtime of MATRIX_RUNTIMES) {
  describe.skipIf(!isRuntimeEnabled(runtime))(
    `real ${runtime} OAR worker matrix probe (opt-in)`,
    () => {
      test('streams records, runs probe_echo HostTool, and leaks no CAIRN_*/OTEL_* child env keys', {
        timeout: PROBE_TIMEOUT_MS,
      }, async () => {
        const home = makeTestTempDir(`cairn-m-${runtime}-h-`);
        const scratch = makeTestTempDir(`cairn-m-${runtime}-w-`);
        const prevCairnSentinel = process.env.CAIRN_PROBE_SENTINEL;
        const prevOtelSentinel = process.env.OTEL_PROBE_SENTINEL;
        process.env.CAIRN_PROBE_SENTINEL = 'must-not-leak';
        process.env.OTEL_PROBE_SENTINEL = 'must-not-leak';
        const echoCalls: string[] = [];

        try {
          const probeEcho: HostToolDefinition = {
            name: 'probe_echo',
            description: 'Echoes the supplied text back verbatim.',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
            },
            invoke: async (args) => {
              const text = String(args.text ?? '');
              echoCalls.push(text);
              return `echo:${text}`;
            },
          };

          const { api, dispatcher, sendFrame } = createMatrixHarness({
            home,
            scratch,
            tools: [probeEcho],
          });
          const sessionId = `m-${runtime}-echo`;
          const frame: MachineOarWorkerEvent = {
            type: 'oar.worker',
            sessionId,
            runtime,
            runEpoch: 1,
            clientMessageId: `${sessionId}-c1`,
            prompt: [
              `1. Call the probe_echo tool once with {"text":"${runtime}"}.`,
              '2. Check the environment variables visible to your shell/process for any key starting with CAIRN_ or OTEL_ (print matching key names only, or NONE if none exist).',
              `3. Reply with the probe_echo result and ENV_CHECK:NONE (or the matching key names). Do not edit any files.`,
            ].join('\n'),
          };

          sendFrame(frame);
          await waitForCondition(
            `${runtime} completion`,
            PROBE_TIMEOUT_MS - 10_000,
            () =>
              dispatcher.inFlightCount === 0 &&
              api.statuses.some((s) => s.status === 'completed' || s.status === 'failed'),
            () =>
              `inFlight=${dispatcher.inFlightCount} statuses=${api.statuses.map((s) => s.status).join(',')}`,
          );

          expect(api.lastStatus()?.status).toBe('completed');
          expect(api.allRecords().length).toBeGreaterThan(0);
          expect(api.duplicateKeys).toEqual([]);
          expect(echoCalls).toContain(runtime);
          const reply = assistantTextOf(api.allRecords());
          expect(reply).toContain(`echo:${runtime}`);
          expect(findLeakedEnvKeys(reply)).toEqual([]);
        } finally {
          if (prevCairnSentinel === undefined) delete process.env.CAIRN_PROBE_SENTINEL;
          else process.env.CAIRN_PROBE_SENTINEL = prevCairnSentinel;
          if (prevOtelSentinel === undefined) delete process.env.OTEL_PROBE_SENTINEL;
          else process.env.OTEL_PROBE_SENTINEL = prevOtelSentinel;
          releaseTestTempDir(scratch);
          releaseTestTempDir(home);
        }
      });

      test('oar.worker.abort frame yields cancelled within 10s with zero orphan processes', {
        timeout: PROBE_TIMEOUT_MS,
      }, async () => {
        const home = makeTestTempDir(`cairn-m-${runtime}-ah-`);
        const scratch = makeTestTempDir(`cairn-m-${runtime}-aw-`);
        try {
          const { api, dispatcher, sendFrame } = createMatrixHarness({ home, scratch });
          const sessionId = `m-${runtime}-abort`;
          sendFrame({
            type: 'oar.worker',
            sessionId,
            runtime,
            runEpoch: 1,
            clientMessageId: `${sessionId}-c1`,
            prompt:
              'Write a very long detailed numbered essay about distributed consensus algorithms. Start immediately, keep writing, do not use tools, and do not stop early.',
          });

          await waitForCondition(
            `${runtime} streaming signal before abort`,
            60_000,
            () => api.allRecords().some((r) => r.kind === 'assistant' || r.kind === 'usage'),
            () => `records=${api.allRecords().length}`,
          );

          const abortStartedAt = Date.now();
          sendFrame({
            type: 'oar.worker.abort',
            sessionId,
            runEpoch: 1,
          });

          await waitForCondition(
            `${runtime} cancelled status`,
            ABORT_DEADLINE_MS,
            () =>
              dispatcher.inFlightCount === 0 &&
              api.statuses.some((s) => s.status === 'failed' || s.status === 'disposed'),
            () =>
              `elapsed=${Date.now() - abortStartedAt}ms statuses=${api.statuses.map((s) => s.status).join(',')}`,
          );

          expect(Date.now() - abortStartedAt).toBeLessThanOrEqual(ABORT_DEADLINE_MS);
          const hasCancelledRecord = api.allRecords().some((r) => {
            const payload = (r.payload ?? {}) as Record<string, unknown>;
            return (
              r.kind === 'lifecycle' &&
              (payload.event === 'abort_requested' || payload.outcome === 'cancelled')
            );
          });
          expect(
            hasCancelledRecord || api.lastStatus()?.status === 'failed',
            'expected cancelled lifecycle record or failed status after abort',
          ).toBe(true);
          expect(countProcessesWithCwd(scratch)).toBe(0);
        } finally {
          releaseTestTempDir(scratch);
          releaseTestTempDir(home);
        }
      });

      test('dispose then resume across epochs preserves nativeSessionId and monotonic globalSeq', {
        timeout: PROBE_TIMEOUT_MS,
      }, async () => {
        const home = makeTestTempDir(`cairn-m-${runtime}-rh-`);
        const scratch = makeTestTempDir(`cairn-m-${runtime}-rw-`);
        try {
          const { api, dispatcher, sendFrame } = createMatrixHarness({ home, scratch });
          const sessionId = `m-${runtime}-resume`;

          sendFrame({
            type: 'oar.worker',
            sessionId,
            runtime,
            runEpoch: 1,
            clientMessageId: `${sessionId}-e1`,
            prompt: `Reply with exactly ${runtime.toUpperCase()}_EPOCH1_OK and do not edit any files.`,
          });

          await waitForCondition(
            `${runtime} epoch 1 completion`,
            90_000,
            () =>
              dispatcher.inFlightCount === 0 &&
              api.statuses.some((s) => s.runEpoch === 1 && s.status === 'completed'),
            () => `statuses=${JSON.stringify(api.statuses)}`,
          );

          const nativeSessionId = api.statuses.find(
            (s) => s.runEpoch === 1 && typeof s.runtimeSessionId === 'string',
          )?.runtimeSessionId;
          expect(nativeSessionId).toBeTruthy();
          const epoch1GlobalSeq = api.lastGlobalSeq();

          sendFrame({
            type: 'oar.worker',
            sessionId,
            runtime,
            runEpoch: 2,
            clientMessageId: `${sessionId}-e2`,
            prompt: `Reply with exactly ${runtime.toUpperCase()}_EPOCH2_OK and do not edit any files.`,
          });

          await waitForCondition(
            `${runtime} epoch 2 completion`,
            90_000,
            () =>
              dispatcher.inFlightCount === 0 &&
              api.statuses.some((s) => s.runEpoch === 2 && s.status === 'completed'),
            () => `statuses=${JSON.stringify(api.statuses)}`,
          );

          const epoch2NativeId = api.statuses.find(
            (s) => s.runEpoch === 2 && typeof s.runtimeSessionId === 'string',
          )?.runtimeSessionId;
          expect(epoch2NativeId).toBe(nativeSessionId);
          expect(api.lastGlobalSeq()).toBeGreaterThan(epoch1GlobalSeq);
          expect(api.duplicateKeys).toEqual([]);
        } finally {
          releaseTestTempDir(scratch);
          releaseTestTempDir(home);
        }
      });

      test('long-blocking ask_user HostTool held for 3 minutes still resolves cleanly', {
        timeout: ASK_USER_TIMEOUT_MS,
      }, async () => {
        const home = makeTestTempDir(`cairn-m-${runtime}-uh-`);
        const scratch = makeTestTempDir(`cairn-m-${runtime}-uw-`);
        let askInvoked = false;
        try {
          const blockingAskUser: HostToolDefinition = {
            name: 'ask_user',
            description: 'Ask the owner a blocking question and wait for their reply.',
            inputSchema: {
              type: 'object',
              properties: {
                question: { type: 'string' },
              },
              required: ['question'],
            },
            invoke: async () => {
              askInvoked = true;
              await new Promise((resolveHold) => setTimeout(resolveHold, ASK_USER_HOLD_MS));
              return 'OWNER_CANARY_ANSWER_42';
            },
          };

          const { api, dispatcher, sendFrame } = createMatrixHarness({
            home,
            scratch,
            tools: [blockingAskUser],
          });
          const sessionId = `m-${runtime}-ask`;
          sendFrame({
            type: 'oar.worker',
            sessionId,
            runtime,
            runEpoch: 1,
            clientMessageId: `${sessionId}-c1`,
            prompt:
              'Call the ask_user tool with {"question":"What is the canary code?"} and wait for the answer. Then reply with only the exact answer string returned by ask_user.',
          });

          await waitForCondition(
            `${runtime} completion after blocking ask_user`,
            ASK_USER_TIMEOUT_MS - 10_000,
            () =>
              dispatcher.inFlightCount === 0 &&
              api.statuses.some((s) => s.status === 'completed' || s.status === 'failed'),
            () =>
              `askInvoked=${askInvoked} statuses=${api.statuses.map((s) => s.status).join(',')}`,
          );

          expect(askInvoked).toBe(true);
          expect(api.lastStatus()?.status).toBe('completed');
          expect(assistantTextOf(api.allRecords())).toContain('OWNER_CANARY_ANSWER_42');
        } finally {
          releaseTestTempDir(scratch);
          releaseTestTempDir(home);
        }
      });
    },
  );
}
