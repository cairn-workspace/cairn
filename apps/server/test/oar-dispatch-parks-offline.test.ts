import { type MachineStreamEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefThread,
  machine as machineTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { ensureChief } from '../src/services/chief-store.js';
import { executeChiefTool, type ChiefToolCtx, type ChiefToolDeps } from '../src/services/chief-tools.js';
import { ensureResearchProject } from '../src/services/projects.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const THREAD_ID = 'chief-thread-parks-offline';

function toolDeps(s: TestServer): ChiefToolDeps {
  return {
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    box: s.secretBox,
    user: s.user,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
    convHub: s.convHub,
    oarWorkers: () => oarWorkerDispatchOf(s.ctx),
  };
}

function toolCtx(s: TestServer): ChiefToolCtx {
  return {
    teamId: s.team.id,
    userId: s.user.id,
    chiefId: 'chief-parks-offline',
    threadId: THREAD_ID,
    chiefAgentId: null,
    conversationId: THREAD_ID,
  };
}

function seedCoordinatorThread(s: TestServer): void {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: THREAD_ID,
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

describe('s51: dispatch parks without runner and resumes on reconnect', () => {
  test('dispatch_task with no connected runner returns parked_offline session with todo queued, then delivers oar.worker when a runner connects', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    seedCoordinatorThread(s);
    const project = ensureResearchProject(s.db, s.team.id);

    const raw = await executeChiefTool(toolDeps(s), toolCtx(s), 'dispatch_task', {
      title: 'Offline task',
      prompt: 'Investigate the cache behavior',
      projectId: project.id,
    });
    const parsed = JSON.parse(raw) as {
      id: string;
      phase: string;
      status: string;
      workerSessionId: string;
      machineId: string | null;
    };

    expect(parsed.status).toBe('parked_offline');
    expect(parsed.machineId).toBeNull();
    expect(parsed.phase).toBe('queued');

    const sessionRow = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, parsed.workerSessionId))
      .get();
    expect(sessionRow?.status).toBe('parked_offline');
    expect(sessionRow?.machineId).toBeNull();

    const todoRow = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, parsed.id))
      .get();
    expect(todoRow?.phase).toBe('queued');
    expect(todoRow?.latestBuildId).toBe(parsed.workerSessionId);

    // Now connect a fake runner over /api/machine/stream and verify it receives the oar.worker event.
    const machineId = insertMachine(s, { name: 'late-runner', online: false });
    const token = `machine-token-${machineId}`;
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(token) })
      .where(eq(machineTable.id, machineId))
      .run();

    const ctrl = new AbortController();
    disposables.push(() => ctrl.abort());
    const streamRes = await s.app.request('/api/machine/stream', {
      headers: { authorization: `Bearer ${token}` },
      signal: ctrl.signal,
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.body).not.toBeNull();

    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const frames: MachineStreamEvent[] = [];
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !frames.some((f) => f.type === 'oar.worker')) {
      const next = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 200)),
      ]);
      if (next === null || next.done) break;
      buf += decoder.decode(next.value, { stream: true });
      let idx = buf.indexOf('\n\n');
      while (idx >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of chunk.split('\n')) {
          if (line.startsWith('data:')) {
            frames.push(JSON.parse(line.slice(5).trim()) as MachineStreamEvent);
          }
        }
        idx = buf.indexOf('\n\n');
      }
    }
    reader.releaseLock();

    const workerFrame = frames.find((f) => f.type === 'oar.worker');
    expect(workerFrame).toBeDefined();
    expect(workerFrame?.type === 'oar.worker' ? workerFrame.sessionId : null).toBe(
      parsed.workerSessionId,
    );
    expect(workerFrame?.type === 'oar.worker' ? workerFrame.prompt : null).toBe(
      'Investigate the cache behavior',
    );

    const updatedSession = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, parsed.workerSessionId))
      .get();
    expect(updatedSession?.status).toBe('opening');
    expect(updatedSession?.machineId).toBe(machineId);
  });
});
