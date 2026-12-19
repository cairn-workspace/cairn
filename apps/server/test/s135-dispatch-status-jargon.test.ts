import { afterEach, describe, expect, test } from 'vitest';
import { chiefThread } from '../src/db/schema.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import {
  describeDispatchOutcome,
  describeInspectStatus,
  describeSteerOutcome,
  describeStopOutcome,
} from '../src/services/coordinator/coordinator-tool-summary.js';
import { DEFAULT_COORDINATOR_REANCHOR_NOTE } from '../src/services/coordinator/prompt-split.js';
import { ensureResearchProject } from '../src/services/projects/projects.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const INTERNAL_JARGON =
  /\b(parked_offline|warm_idle|live_steer|followup_resume|rate_limited|waiting_approval|waiting_question|needs_attention|disposed|opening|stopping|queued|queue)\b|排进队列|排队|队列/i;

function seedThread(s: TestServer, id: string): void {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
}

describe('s135: coordinator tool results use plain owner-facing language without internal status jargon', () => {
  test('every dispatch, steer, stop, and inspect outcome produces plain text with zero internal status tokens', () => {
    for (const status of ['opening', 'active', 'parked_offline', 'rate_limited', 'failed']) {
      for (const machineName of ['Mac mini', null]) {
        const { summary, note } = describeDispatchOutcome({ status, machineName });
        expect(summary.length).toBeGreaterThan(10);
        expect(summary).not.toMatch(INTERNAL_JARGON);
        expect(note).not.toMatch(INTERNAL_JARGON);
        if (machineName !== null && status !== 'rate_limited') {
          expect(summary).toContain(machineName);
        }
      }
    }

    for (const mode of ['live_steer', 'followup_resume', 'followup_queued'] as const) {
      const text = describeSteerOutcome({ mode, machineName: 'tw-dev' });
      expect(text).toContain('tw-dev');
      expect(text).not.toMatch(INTERNAL_JARGON);
    }

    for (const status of ['stopping', 'disposed', 'failed', 'active']) {
      for (const delivered of [true, false]) {
        const text = describeStopOutcome({ status, delivered });
        expect(text.length).toBeGreaterThan(10);
        expect(text).not.toMatch(INTERNAL_JARGON);
      }
    }

    for (const status of [
      'opening',
      'active',
      'warm_idle',
      'parked_offline',
      'rate_limited',
      'waiting_approval',
      'waiting_question',
      'needs_attention',
      'stopping',
      'disposed',
      'failed',
    ]) {
      const text = describeInspectStatus({ status, machineName: 'tw-dev' });
      expect(text.length).toBeGreaterThan(5);
      expect(text).not.toMatch(INTERNAL_JARGON);
    }

    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toContain('Never quote internal status/phase codes');
  });

  test('dispatch_task offline outcome includes plain summary and note with zero internal status tokens', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    seedThread(s, 'chief-s135-offline');
    const project = ensureResearchProject(s.db, s.team.id);

    const raw = (await testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId: 'chief-s135-offline',
      sessionId: 'coord-s135-offline',
      projectId: project.id,
    }).invoke({
      title: 'Offline task',
      prompt: 'Check status',
      projectId: project.id,
    })) as { status: string; workerSessionId: string; summary?: string; note?: string };

    expect(raw.status).toBe('parked_offline');
    expect(typeof raw.summary).toBe('string');
    expect(raw.summary).not.toMatch(INTERNAL_JARGON);
    expect(raw.summary?.toLowerCase()).toMatch(/offline|no computer is currently online/);
    expect(typeof raw.note).toBe('string');
    expect(raw.note).not.toMatch(INTERNAL_JARGON);

    const inspected = (await testCoordinatorMcpTool(s, 'inspect_task', {
      threadId: 'chief-s135-offline',
      sessionId: 'coord-s135-offline',
    }).invoke({ sessionId: raw.workerSessionId })) as { summary?: string };
    expect(typeof inspected.summary).toBe('string');
    expect(inspected.summary).not.toMatch(INTERNAL_JARGON);
    expect(inspected.summary?.toLowerCase()).toMatch(/offline|no computer is (currently )?online/);
  });

  test('dispatch_task online outcome names machine and has zero internal status tokens', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    seedThread(s, 'chief-s135-online');
    const project = ensureResearchProject(s.db, s.team.id);
    const machineId = insertMachine(s, { name: 'tw-dev-s135' });
    const unsub = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(unsub);

    const raw = (await testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId: 'chief-s135-online',
      sessionId: 'coord-s135-online',
      projectId: project.id,
    }).invoke({
      title: 'Online task',
      prompt: 'Run check',
      projectId: project.id,
      machineId,
    })) as {
      status: string;
      workerSessionId: string;
      machineName?: string;
      summary?: string;
      note?: string;
    };

    expect(raw.status).toBe('opening');
    expect(raw.machineName).toBe('tw-dev-s135');
    expect(raw.summary).toContain('tw-dev-s135');
    expect(raw.summary).not.toMatch(INTERNAL_JARGON);
    expect(raw.note).not.toMatch(INTERNAL_JARGON);

    const steered = (await testCoordinatorMcpTool(s, 'steer_task', {
      threadId: 'chief-s135-online',
      sessionId: 'coord-s135-online',
    }).invoke({ sessionId: raw.workerSessionId, text: 'extra note' })) as { summary?: string };
    expect(steered.summary).toContain('tw-dev-s135');
    expect(steered.summary).not.toMatch(INTERNAL_JARGON);

    const stopped = (await testCoordinatorMcpTool(s, 'stop_task', {
      threadId: 'chief-s135-online',
      sessionId: 'coord-s135-online',
    }).invoke({ sessionId: raw.workerSessionId })) as { summary?: string };
    expect(typeof stopped.summary).toBe('string');
    expect(stopped.summary).not.toMatch(INTERNAL_JARGON);
  });
});
