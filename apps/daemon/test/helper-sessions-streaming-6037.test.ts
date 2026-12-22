import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RawEvent } from '@botiverse/oar';
import type { StreamAppendRequest } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  HelperCrewManager,
  type HelperSubagent,
  type HelperSubagentInfo,
  type HelperSubagentReport,
  type HelperSubagents,
} from '../src/runtime/oar/helper-crew.js';
import { createOarLifecycleStore } from '../src/runtime/oar/lifecycle-store.js';

function rawTextEvent(sessionId: string, seq: number, text: string): RawEvent {
  return {
    kind: 'frame',
    seq,
    sessionId,
    agentPath: [],
    receivedAt: 1000 + seq,
    body: {
      type: 'message',
      native: {},
      events: [{ kind: 'text_delta', text }],
    },
  } as unknown as RawEvent;
}

function createStreamingFakeCrew() {
  const agents = new Map<string, HelperSubagent>();
  const infos = new Map<string, HelperSubagentInfo>();
  const handlers = new Set<(report: HelperSubagentReport) => void>();
  const rawListeners = new Map<string, Set<(raw: RawEvent) => void>>();
  const history = new Map<string, RawEvent[]>();
  let seq = 0;

  const crew: HelperSubagents = {
    async spawn(options) {
      seq += 1;
      const id = options.name ?? `helper-${seq}`;
      const nativeSessionId = `native-${id}`;
      const listeners = new Set<(raw: RawEvent) => void>();
      rawListeners.set(id, listeners);
      const info: HelperSubagentInfo = {
        id,
        ...(options.name !== undefined ? { name: options.name } : {}),
        runtime: options.runtime,
        sessionId: nativeSessionId,
        state: 'running',
        turns: 0,
      };
      infos.set(id, info);
      const agent: HelperSubagent = {
        id,
        ...(options.name !== undefined ? { name: options.name } : {}),
        runtime: options.runtime,
        session: {
          id: nativeSessionId,
          rawEvents(observer, cursor) {
            const afterSeq = cursor?.afterSeq ?? -1;
            for (const ev of history.get(id) ?? []) {
              if (ev.seq > afterSeq) observer(ev);
            }
            listeners.add(observer);
            return () => listeners.delete(observer);
          },
        },
        info: () => infos.get(id) ?? info,
        send: async () => ({ kind: 'accepted', landed: 'prompted' }),
        interrupt: async () => ({ kind: 'accepted' }),
        close: async () => {
          const prev = infos.get(id);
          if (prev) infos.set(id, { ...prev, state: 'closed' });
        },
      };
      agents.set(id, agent);
      return { kind: 'spawned', agent };
    },
    get: (id) => agents.get(id),
    list: () => [...infos.values()],
    onReport(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    close: async () => {
      for (const agent of agents.values()) await agent.close();
    },
  };

  return {
    crew,
    emitRaw(id: string, ev: RawEvent) {
      const list = history.get(id) ?? [];
      list.push(ev);
      history.set(id, list);
      for (const listener of rawListeners.get(id) ?? []) listener(ev);
    },
    emitReport(report: HelperSubagentReport) {
      for (const handler of handlers) handler(report);
    },
  };
}

describe('HelperCrewManager server session streaming (#6037)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('streams records via spool across transient disconnect without duplication or loss', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cairn-helper-stream-6037-'));
    dirs.push(dir);
    const store = createOarLifecycleStore(dir);
    const fake = createStreamingFakeCrew();

    let failAppend = true;
    const accepted = new Map<string, StreamAppendRequest['records'][number]>();
    const reports: Array<{ sessionId: string; outcome: string; summary: string }> = [];
    let currentEpoch = 1;

    const manager = new HelperCrewManager({
      parentSessionId: 'worker-1',
      parentCwd: dir,
      parentRunEpoch: () => 1,
      lifecycleStore: store,
      createSubagents: () => fake.crew,
      transport: {
        admitHelper: async () => ({
          outcome: 'admitted',
          helperSessionId: 'hs_test_1',
          state: 'active',
          runEpoch: 1,
          session: {
            id: 'hs_test_1',
            teamId: 'team-1',
            kind: 'helper',
            runtime: 'codex',
            runtimeSessionId: null,
            machineId: 'm-1',
            parentSessionId: 'worker-1',
            workspaceMode: 'shared',
            sharedWrite: false,
            queuedAt: null,
            status: 'active',
            runEpoch: 1,
            nextGlobalSeq: 1,
            epochCursors: {},
            checkpointEveryRecords: 1000,
            disposeAfterIdleMs: null,
            createdAt: 1,
            updatedAt: 1,
            closedAt: null,
          },
        }),
        appendHelperRecords: async (_id, body) => {
          if (failAppend) {
            throw Object.assign(new Error('network down'), { status: 503 });
          }
          let duplicates = 0;
          let added = 0;
          for (const rec of body.records) {
            const key = `${body.runEpoch}:${rec.oarSeq}`;
            if (accepted.has(key)) {
              duplicates += 1;
            } else {
              accepted.set(key, rec);
              added += 1;
            }
          }
          return {
            sessionId: body.sessionId,
            runEpoch: body.runEpoch,
            accepted: added,
            duplicates,
            lastGlobalSeq: accepted.size,
          };
        },
        reopenHelperTurn: async (id) => {
          currentEpoch += 1;
          return {
            ok: true,
            runEpoch: currentEpoch,
            session: {
              id,
              teamId: 'team-1',
              kind: 'helper',
              runtime: 'codex',
              runtimeSessionId: 'native-reviewer',
              machineId: 'm-1',
              parentSessionId: 'worker-1',
              workspaceMode: 'shared',
              sharedWrite: false,
              queuedAt: null,
              status: 'active',
              runEpoch: currentEpoch,
              nextGlobalSeq: accepted.size + 1,
              epochCursors: {},
              checkpointEveryRecords: 1000,
              disposeAfterIdleMs: null,
              createdAt: 1,
              updatedAt: 3,
              closedAt: null,
            },
          };
        },
        postHelperServerReport: async (id, body) => {
          reports.push({ sessionId: id, outcome: body.outcome, summary: body.summary });
          return {
            reportId: 'hr_1',
            duplicate: false,
            deliveryState: 'pending',
            shouldDeliverToParent: true,
            session: {
              id,
              teamId: 'team-1',
              kind: 'helper',
              runtime: 'codex',
              runtimeSessionId: body.runtimeSessionId ?? null,
              machineId: 'm-1',
              parentSessionId: 'worker-1',
              workspaceMode: 'shared',
              sharedWrite: false,
              queuedAt: null,
              status: 'completed',
              runEpoch: 1,
              nextGlobalSeq: accepted.size + 1,
              epochCursors: { '1': accepted.size - 1 },
              checkpointEveryRecords: 1000,
              disposeAfterIdleMs: null,
              createdAt: 1,
              updatedAt: 2,
              closedAt: 2,
            },
          };
        },
      },
    });

    const spawned = await manager.callHelper({
      runtime: 'codex',
      task: 'Check files',
      name: 'reviewer',
    });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;
    expect(spawned.sessionId).toBe('hs_test_1');

    fake.emitRaw('reviewer', rawTextEvent('native-reviewer', 0, 'chunk-1 '));
    fake.emitRaw('reviewer', rawTextEvent('native-reviewer', 1, 'chunk-2'));
    await new Promise((r) => setTimeout(r, 40));
    expect(store.unackedBufferFor('hs_test_1').length).toBe(2);
    expect(manager.heldHelperSessions()).toEqual([
      { sessionId: 'hs_test_1', runEpoch: 1, phase: 'active' },
    ]);

    failAppend = false;
    fake.emitReport({
      id: 'reviewer',
      name: 'reviewer',
      runtime: 'codex',
      sessionId: 'native-reviewer',
      turn: 1,
      outcome: { kind: 'completed' },
      text: 'chunk-1 chunk-2',
      endedAt: 2000,
    });
    await manager.flushReports();
    await manager.flushPendingTerminals();

    expect([...accepted.keys()].sort()).toEqual(['1:0', '1:1']);
    expect(store.unackedBufferFor('hs_test_1')).toEqual([]);
    expect(reports).toEqual([
      { sessionId: 'hs_test_1', outcome: 'completed', summary: 'chunk-1 chunk-2' },
    ]);

    const sent = await manager.sendHelper('hs_test_1', 'follow up', 'followup');
    expect(sent.ok).toBe(true);
    expect(currentEpoch).toBe(2);
    fake.emitRaw('reviewer', rawTextEvent('native-reviewer', 2, 'turn-2-chunk'));
    await new Promise((r) => setTimeout(r, 40));
    expect([...accepted.keys()].sort()).toEqual(['1:0', '1:1', '2:0']);
    const turn2Rec = accepted.get('2:0');
    expect((turn2Rec?.payload as { text?: string })?.text).toBe('turn-2-chunk');
  });

  test('queued helper waits for server wait-slot admission before spawning locally', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cairn-helper-queue-6037-'));
    dirs.push(dir);
    const fake = createStreamingFakeCrew();
    let releaseSlot!: () => void;
    const slotGate = new Promise<void>((resolve) => {
      releaseSlot = resolve;
    });
    const manager = new HelperCrewManager({
      parentSessionId: 'worker-1',
      parentCwd: dir,
      createSubagents: () => fake.crew,
      transport: {
        admitHelper: async () => ({
          outcome: 'queued',
          helperSessionId: 'hs_queued_1',
          state: 'queued',
          position: 1,
          runEpoch: 1,
          session: {
            id: 'hs_queued_1',
            teamId: 'team-1',
            kind: 'helper',
            runtime: 'codex',
            runtimeSessionId: null,
            machineId: 'm-1',
            parentSessionId: 'worker-1',
            workspaceMode: 'shared',
            sharedWrite: false,
            queuedAt: 1,
            status: 'opening',
            runEpoch: 1,
            nextGlobalSeq: 1,
            epochCursors: {},
            checkpointEveryRecords: 1000,
            disposeAfterIdleMs: null,
            createdAt: 1,
            updatedAt: 1,
            closedAt: null,
          },
        }),
        waitHelperSlot: async () => {
          await slotGate;
          return { status: 'admitted', sessionStatus: 'active' };
        },
      },
    });

    const res = await manager.callHelper({
      runtime: 'codex',
      task: 'Wait for slot',
      name: 'queued-helper',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.state).toBe('queued');
    expect(fake.crew.list().length).toBe(0);

    releaseSlot();
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.crew.list().length).toBe(1);
    expect(manager.listHelpers()[0]?.id).toBe('hs_queued_1');
  });
});
