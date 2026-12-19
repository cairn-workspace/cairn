import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OAR_MANAGED_HARNESSES } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { team } from '../src/db/schema.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { readRunTrace } from '../src/services/oar/run-trace.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function setupStore(nowMs = 1_700_000_000_000) {
  const dir = mkdtempSync(join(tmpdir(), 's171-server-'));
  tempDirs.push(dir);
  let clock = nowMs;
  const db = openMemoryDb();
  db.insert(team)
    .values({
      id: 'team-s171',
      name: 's171 team',
      createdAt: clock,
    })
    .run();
  const streamsDir = join(dir, 'streams');
  const store = new OarStreamStore({
    db,
    streamsDir,
    now: () => clock,
    openingTimeoutMs: 5_000,
  });
  return {
    db,
    store,
    streamsDir,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('s171 prod task failure attribution', () => {
  test('reconcileOpeningSessions writes durable error record with FailureClass and model, and getRunTrace exposes both', async () => {
    const { db, store, streamsDir, advance } = setupStore();
    const created = await store.createSession({
      teamId: 'team-s171',
      kind: 'worker',
      runtime: 'pi',
    });
    store.writeSessionMetadata(created.id, {
      prompt: 'Create hello.txt',
      model: 'anthropic-ultra/claude-sonnet-5-5',
    });

    advance(10_000);
    const reconciled = store.reconcileOpeningSessions({
      kind: 'worker',
      isMachineConnected: () => true,
    });
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]?.reason).toBe('opening_timeout');

    const records = store.readAll(created.id);
    expect(records.length).toBeGreaterThan(0);
    const errRecord = records.find((r) => r.kind === 'error');
    expect(errRecord).toBeDefined();
    expect(errRecord?.payload).toMatchObject({
      event: 'opening_timeout',
      failure: 'runtime_exited',
      model: 'anthropic-ultra/claude-sonnet-5-5',
    });

    const trace = readRunTrace(db, 'team-s171', created.id, false, { streamsDir });
    expect(trace).not.toBeNull();
    expect(trace?.status).toBe('failed');
    expect(trace?.models).toContain('anthropic-ultra/claude-sonnet-5-5');
    expect(trace?.failure?.text).toContain('runtime_exited:');
    expect(trace?.failure?.text).not.toBe('session failed');
  });

  test('getRunTrace includes dispatched metadata model and FailureClass even for a legacy failed session with zero stream records', async () => {
    const { db, store, streamsDir } = setupStore();
    const created = await store.createSession({
      teamId: 'team-s171',
      kind: 'worker',
      runtime: 'pi',
    });
    store.writeSessionMetadata(created.id, {
      prompt: 'Reply with OK',
      model: 'anthropic-ultra/claude-sonnet-5-5',
    });
    await store.updateSessionStatus({
      sessionId: created.id,
      status: 'failed',
    });

    const trace = readRunTrace(db, 'team-s171', created.id, false, { streamsDir });
    expect(trace).not.toBeNull();
    expect(trace?.status).toBe('failed');
    expect(trace?.models).toEqual(['anthropic-ultra/claude-sonnet-5-5']);
    expect(trace?.failure?.text).toBe('runtime_exited: session failed');
  });

  test('readRunTrace attributes FailureClass and model for bare exited error record', async () => {
    const { db, store, streamsDir } = setupStore();
    const created = await store.createSession({
      teamId: 'team-s171',
      kind: 'worker',
      runtime: 'pi',
    });
    store.writeSessionMetadata(created.id, {
      prompt: 'Reply with OK',
      model: 'anthropic-ultra/claude-sonnet-5-5',
    });
    await store.append({
      sessionId: created.id,
      runEpoch: created.runEpoch,
      records: [{ oarSeq: 0, kind: 'error', at: 1000, payload: { event: 'exited', code: 1 } }],
    });
    await store.updateSessionStatus({
      sessionId: created.id,
      status: 'failed',
    });

    const trace = readRunTrace(db, 'team-s171', created.id, false, { streamsDir });
    expect(trace).not.toBeNull();
    expect(trace?.models).toEqual(['anthropic-ultra/claude-sonnet-5-5']);
    expect(trace?.failure?.text).toBe('runtime_exited: exited (code 1)');
  });

  test('readRunTrace attributes invalid_request for runner_refused error record lacking failure', async () => {
    const { db, store, streamsDir } = setupStore();
    const created = await store.createSession({
      teamId: 'team-s171',
      kind: 'worker',
      runtime: 'pi',
    });
    store.writeSessionMetadata(created.id, {
      prompt: 'Reply with OK',
      model: 'anthropic-ultra/claude-sonnet-5-5',
    });
    await store.append({
      sessionId: created.id,
      runEpoch: created.runEpoch,
      records: [
        {
          oarSeq: 0,
          kind: 'error',
          at: 1000,
          payload: {
            event: 'runner_refused',
            outcome: 'failed',
            reason:
              "workspace prepare failed: git clone failed (exit 128): fatal: repository '/tmp/missing' does not exist",
          },
        },
      ],
    });
    await store.updateSessionStatus({
      sessionId: created.id,
      status: 'failed',
    });

    const trace = readRunTrace(db, 'team-s171', created.id, false, { streamsDir });
    expect(trace).not.toBeNull();
    expect(trace?.models).toEqual(['anthropic-ultra/claude-sonnet-5-5']);
    expect(trace?.failure?.text).toMatch(/^invalid_request: workspace prepare failed:/);
  });

  test('readRunTrace classifies runtime_exit Invalid params model error as model_unavailable instead of unknown (all 24 OAR harnesses)', async () => {
    const { db, store, streamsDir } = setupStore();
    for (const harness of OAR_MANAGED_HARNESSES) {
      const created = await store.createSession({
        teamId: 'team-s171',
        kind: 'worker',
        runtime: harness.id,
      });
      store.writeSessionMetadata(created.id, {
        prompt: 'Reply OK',
        model: `${harness.id}/swe-2-1`,
      });
      await store.append({
        sessionId: created.id,
        runEpoch: created.runEpoch,
        records: [
          {
            oarSeq: 0,
            kind: 'error',
            at: 1000,
            payload: {
              code: 'runtime_exit',
              reason: "Invalid params: Invalid value 'swe-2-1' for config option 'model'",
            },
          },
        ],
      });
      await store.updateSessionStatus({
        sessionId: created.id,
        status: 'failed',
      });

      const trace = readRunTrace(db, 'team-s171', created.id, false, { streamsDir });
      expect(trace, `trace for ${harness.id}`).not.toBeNull();
      expect(trace?.models, `models for ${harness.id}`).toContain(`${harness.id}/swe-2-1`);
      expect(trace?.failure?.text, `failure for ${harness.id}`).toMatch(
        /^model_unavailable: Invalid params:/,
      );
    }
  });

  test('readRunTrace refines missing/unknown FailureClass across all structured error classes (0 opaque unknown)', async () => {
    const { db, store, streamsDir } = setupStore();
    const cases: Array<{ reason: string; expected: string }> = [
      { reason: '400 Your credit balance is too low to access the API', expected: 'billing' },
      { reason: 'Synthetic usage limit reached for test workspace', expected: 'quota' },
      { reason: '429 Too Many Requests: rate limit exceeded', expected: 'rate_limited' },
      { reason: '401 Unauthorized: invalid api key', expected: 'auth' },
      {
        reason: "Invalid params: Invalid value 'swe-2.5' for config option 'model'",
        expected: 'model_unavailable',
      },
      {
        reason: 'prompt is too long: maximum context length exceeded',
        expected: 'input_too_large',
      },
      { reason: 'Invalid params: -32602 missing required field', expected: 'invalid_request' },
      { reason: '503 Service Unavailable: upstream overloaded', expected: 'overloaded' },
      { reason: 'fetch failed: ECONNREFUSED 127.0.0.1:443', expected: 'provider' },
      { reason: 'spawn /bin/missing ENOENT', expected: 'runtime_exited' },
    ];
    for (const c of cases) {
      const created = await store.createSession({
        teamId: 'team-s171',
        kind: 'worker',
        runtime: 'devin',
      });
      store.writeSessionMetadata(created.id, {
        prompt: 'Fault injection',
        model: `devin/${c.expected}`,
      });
      await store.append({
        sessionId: created.id,
        runEpoch: created.runEpoch,
        records: [
          {
            oarSeq: 0,
            kind: 'error',
            at: 1000,
            payload: { code: 'runtime_exit', failure: 'unknown', reason: c.reason },
          },
        ],
      });
      await store.updateSessionStatus({ sessionId: created.id, status: 'failed' });
      const trace = readRunTrace(db, 'team-s171', created.id, false, { streamsDir });
      expect(trace?.models).toContain(`devin/${c.expected}`);
      expect(trace?.failure?.text).toMatch(new RegExp(`^${c.expected}:\\s+`));
    }
  });
});
