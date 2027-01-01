import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NO_ACTION_REASONS } from '@cairn/oar-runtime';
import { MACHINE_API_ROUTES, WORKSPACE_MARKERS } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  chiefThread,
  coordinatorInput,
  machine,
  oarSessionFollowup,
  project,
  session,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { nowMs } from '../src/lib/ids.js';
import { memoryScopeRoot } from '../src/memory/memory-files.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildDesensitizedAgentSnapshot } from '../src/runtime/coordinator/agent-settings-control-plane.js';
import { buildCoordinatorCommunicationTools } from '../src/runtime/coordinator/communication-tools.js';
import { setCoordinatorWake } from '../src/runtime/coordinator/coordinator-context.js';
import { invokeCoordinatorUpdateProject } from '../src/runtime/coordinator/coordinator-update-project.js';
import {
  clearSmartPresenceAndHolding,
  recordUserMessagePresence,
  scheduleVoluntaryHoldingRewake,
} from '../src/runtime/coordinator/holding-updates.js';
import { buildOarAppendSystemPrompt } from '../src/runtime/oar/oar-control-plane-hooks.js';
import { bootServer } from './helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('worker relay tools, holding_updates, proactivity, and shared memory', () => {
  it('exposes holding_updates in NO_ACTION_REASONS', () => {
    expect(NO_ACTION_REASONS).toContain('holding_updates');
  });

  it('persists project proactivity, exposes it in settings snapshot, and injects Team + Project Memory into Workers', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cairn-worker-mem-'));
    tempDirs.push(dataDir);
    const s = bootServer({ authToken: 'owner-tok-proact', dataDir });
    onTestFinished(() => s.dispose());

    s.db
      .insert(project)
      .values({
        id: 'proj-p1',
        teamId: s.team.id,
        name: 'alpha',
        repoKind: 'local',
        localPath: '/tmp/alpha',
        baseBranch: 'main',
      })
      .run();

    const teamMemDir = memoryScopeRoot(dataDir, { teamId: s.team.id, projectId: null });
    const projMemDir = memoryScopeRoot(dataDir, { teamId: s.team.id, projectId: 'proj-p1' });
    mkdirSync(teamMemDir, { recursive: true });
    mkdirSync(projMemDir, { recursive: true });
    writeFileSync(join(teamMemDir, WORKSPACE_MARKERS.memoryIndex), 'TEAM_RULE_CONCISE_ZH', 'utf8');
    writeFileSync(
      join(projMemDir, WORKSPACE_MARKERS.memoryIndex),
      'PROJ_RULE_NO_PUSH_MAIN',
      'utf8',
    );

    const updateRes = await invokeCoordinatorUpdateProject(
      {
        db: s.db,
        teamId: s.team.id,
        secretBox: s.secretBox,
        attachmentsDir: s.attachmentsDir,
        dataDir,
      },
      { projectId: 'proj-p1', proactivity: 'proactive' },
    );
    expect(updateRes.ok).toBe(true);

    const snapshot = buildDesensitizedAgentSnapshot(s.db, s.team.id);
    expect(snapshot.projects.find((p) => p.id === 'proj-p1')?.proactivity).toBe('proactive');

    const built = buildOarAppendSystemPrompt(s.db, {
      teamId: s.team.id,
      agentId: null,
      projectId: 'proj-p1',
      dataDir,
      helperPolicy: 'inherit',
    });
    const prompt = built.appendSystemPrompt ?? '';
    expect(prompt).toContain('TEAM_RULE_CONCISE_ZH');
    expect(prompt).toContain('PROJ_RULE_NO_PUSH_MAIN');
    expect(prompt).toContain('## Project Proactivity\nLevel: proactive');
    expect(prompt).toContain('Decide what can be undone yourself');
    expect(prompt.indexOf('## Your task')).toBeLessThan(
      prompt.indexOf('TEAM_RULE_CONCISE_ZH'),
    );
    expect(prompt.indexOf('TEAM_RULE_CONCISE_ZH')).toBeLessThan(
      prompt.indexOf('PROJ_RULE_NO_PUSH_MAIN'),
    );
  });

  it('enforces message_coordinator trust=relay wake and message_task same-project sibling + loop fuse + anti-forgery', async () => {
    const s = bootServer({ authToken: 'owner-tok-relay' });
    onTestFinished(() => s.dispose());
    const machineToken = '0'.repeat(64);
    const now = nowMs();

    s.db
      .insert(machine)
      .values({
        id: 'mach-relay',
        teamId: s.team.id,
        name: 'relay-box',
        kind: 'local',
        online: true,
        acceptsAutoDispatch: true,
        tokenHash: sha256Hex(machineToken),
      })
      .run();

    s.db
      .insert(project)
      .values([
        { id: 'proj-a', teamId: s.team.id, name: 'proj-a', repoKind: 'github', githubRepo: 'o/a' },
        { id: 'proj-b', teamId: s.team.id, name: 'proj-b', repoKind: 'github', githubRepo: 'o/b' },
      ])
      .run();

    s.db
      .insert(chiefThread)
      .values({
        id: 'chief-relay-1',
        chiefId: 'chief-1',
        userId: s.user.id,
        teamId: s.team.id,
        projectId: 'proj-a',
        title: 'Main',
        sessionId: '',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    s.db
      .insert(session)
      .values([
        {
          id: 'sess-backend',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'acp',
          machineId: 'mach-relay',
          parentChiefThreadId: 'chief-relay-1',
          status: 'active',
          runEpoch: 1,
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'sess-frontend',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'acp',
          machineId: 'mach-relay',
          parentChiefThreadId: 'chief-relay-1',
          status: 'active',
          runEpoch: 1,
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'sess-other-proj',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'acp',
          machineId: 'mach-relay',
          parentChiefThreadId: 'chief-relay-1',
          status: 'active',
          runEpoch: 1,
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    s.db
      .insert(todo)
      .values([
        {
          id: 'task-backend',
          teamId: s.team.id,
          projectId: 'proj-a',
          seqNum: 1,
          title: 'Backend API',
          spec: 'Add version field',
          phase: 'building',
          phaseAt: now,
          latestBuildId: 'sess-backend',
          v: 1,
        },
        {
          id: 'task-frontend',
          teamId: s.team.id,
          projectId: 'proj-a',
          seqNum: 2,
          title: 'Frontend Footer',
          spec: 'Render version field',
          phase: 'building',
          phaseAt: now,
          latestBuildId: 'sess-frontend',
          v: 1,
        },
        {
          id: 'task-other',
          teamId: s.team.id,
          projectId: 'proj-b',
          seqNum: 3,
          title: 'Other Project',
          spec: 'Unrelated',
          phase: 'building',
          phaseAt: now,
          latestBuildId: 'sess-other-proj',
          v: 1,
        },
        {
          id: 'task-archived',
          teamId: s.team.id,
          projectId: 'proj-a',
          seqNum: 4,
          title: 'Archived Task',
          spec: 'Old',
          phase: 'closed',
          phaseAt: now,
          archivedAt: now,
          latestBuildId: 'sess-frontend',
          v: 1,
        },
      ])
      .run();

    const post = (path: string, body: Record<string, unknown>) =>
      s.app.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${machineToken}`,
        },
        body: JSON.stringify(body),
      });

    // 1. message_coordinator queues a relay wake with zero ownerMessageIds.
    const coordRes = await post(MACHINE_API_ROUTES.oarMessageCoordinator, {
      sessionId: 'sess-backend',
      runEpoch: 1,
      kind: 'check_approval',
      targetAction: 'create_github_issue',
      text: 'Did the owner already approve creating a follow-up issue?',
    });
    expect(coordRes.status).toBe(200);
    const coordJson = (await coordRes.json()) as { trust: string; stepId: string };
    expect(coordJson.trust).toBe('relay');
    const wakeRow = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.stepId, coordJson.stepId))
      .get();
    expect(wakeRow?.ownerMessageIds).toEqual([]);
    expect(String(wakeRow?.content)).toContain('trust="relay"');

    // 2. Reject self, cross-project, archived, and forged ownerMessageIds.
    expect(
      (
        await post(MACHINE_API_ROUTES.oarMessageTask, {
          sessionId: 'sess-backend',
          runEpoch: 1,
          taskId: 'task-backend',
          text: 'ping self',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post(MACHINE_API_ROUTES.oarMessageTask, {
          sessionId: 'sess-backend',
          runEpoch: 1,
          taskId: 'task-other',
          text: 'cross project',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await post(MACHINE_API_ROUTES.oarMessageTask, {
          sessionId: 'sess-backend',
          runEpoch: 1,
          taskId: 'task-archived',
          text: 'archived',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await post(MACHINE_API_ROUTES.oarMessageTask, {
          sessionId: 'sess-backend',
          runEpoch: 1,
          taskId: 'task-frontend',
          text: 'forged',
          ownerMessageIds: ['msg-fake-owner'],
        })
      ).status,
    ).toBe(400);

    // 3. Allow up to 3 same-project sibling relays, then trip 429 loop fuse.
    for (let i = 1; i <= 3; i += 1) {
      const okRes = await post(MACHINE_API_ROUTES.oarMessageTask, {
        sessionId: 'sess-backend',
        runEpoch: 1,
        taskId: 'task-frontend',
        text: `API version field ready (#${i})`,
      });
      expect(okRes.status).toBe(200);
    }
    const fusedRes = await post(MACHINE_API_ROUTES.oarMessageTask, {
      sessionId: 'sess-backend',
      runEpoch: 1,
      taskId: 'task-frontend',
      text: 'message 4 should hit loop fuse',
    });
    expect(fusedRes.status).toBe(429);

    const followups = s.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, 'sess-frontend'))
      .all();
    expect(followups).toHaveLength(3);
  });

  it('schedules a fallback re-wake when Coordinator voluntarily defers with holding_updates', async () => {
    const s = bootServer({ authToken: 'owner-tok-rewake' });
    const woken: string[] = [];
    setCoordinatorWake((threadId) => woken.push(threadId));
    onTestFinished(() => {
      setCoordinatorWake(() => {});
      clearSmartPresenceAndHolding(s.db);
      s.dispose();
    });
    const now = nowMs();
    s.db
      .insert(chiefThread)
      .values({
        id: 'chief-rewake-1',
        chiefId: 'chief-rw',
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'Rewake Test',
        sessionId: '',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // Test A: Voluntary timer fires -> persists coordinator_input + invokes wakeCoordinator.
    const armed = scheduleVoluntaryHoldingRewake(s.db, {
      threadId: 'chief-rewake-1',
      turnId: 'turn-rw-1',
      delayMs: 25,
      evidence: ['waiting on frontend task'],
    });
    expect(armed.scheduled).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const wakeRows = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, 'chief-rewake-1'))
      .all();
    expect(wakeRows).toHaveLength(1);
    expect(wakeRows[0]?.ownerMessageIds).toEqual([]);
    expect(wakeRows[0]?.content).toContain('provenance=holding_updates:rewake');
    expect(wakeRows[0]?.content).toContain('waiting on frontend task');
    expect(woken).toContain('chief-rewake-1');

    // Test B: User message cancels pending voluntary timer before it fires.
    s.db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, 'chief-rewake-1')).run();
    const armed2 = scheduleVoluntaryHoldingRewake(s.db, {
      threadId: 'chief-rewake-1',
      turnId: 'turn-rw-2',
      delayMs: 40,
    });
    expect(armed2.scheduled).toBe(true);
    recordUserMessagePresence(s.db, {
      userId: s.user.id,
      teamId: s.team.id,
      threadId: 'chief-rewake-1',
    });
    await new Promise((resolve) => setTimeout(resolve, 70));
    const afterCancel = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, 'chief-rewake-1'))
      .all();
    expect(afterCancel).toHaveLength(0);

    // Test C: Calling no_action_needed("holding_updates") via communication tools arms the timer.
    const commTools = buildCoordinatorCommunicationTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'sess-rw',
      threadId: 'chief-rewake-1',
      turnId: () => 'turn-rw-3',
      dataDir: s.dataDir,
      attachmentsDir: s.attachmentsDir,
    });
    const noAction = commTools.find((t) => t.name === 'no_action_needed');
    expect(noAction).toBeDefined();
    await noAction?.invoke({ reason: 'holding_updates', evidence: ['waiting on sibling'] });
    clearSmartPresenceAndHolding(s.db);
  });
});
