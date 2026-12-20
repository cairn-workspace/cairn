import { join } from 'node:path';
import type { DesignPageRecord, DesignVersionRecord } from '@cairn/shared';
import { replyDiagramFileName } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, todo as todoTable } from '../src/db/schema.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import type { MachineDeps, StepRow } from '../src/services/machines/machine-deps.js';
import { settleCoordinatorTurn } from '../src/services/oar/agent-turn-kernel.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { syncOarWorkerTodoStatus } from '../src/services/oar/oar-worker-todo-sync.js';
import { ensureResearchProject } from '../src/services/projects/projects.js';
import { backfillReplyDiagrams } from '../src/services/tasks/reply-diagrams.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const FLOW = ['flowchart TD', '  A[收到需求] --> B[执行机]', '  B --> C[部署]'].join('\n');
const SEQUENCE = [
  'sequenceDiagram',
  '  Owner->>Coordinator: 画图',
  '  Coordinator-->>Owner: 好',
].join('\n');

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function world() {
  const s = bootServer();
  disposables.push(() => s.dispose());
  insertMachine(s, { name: 'runner-1' });
  seedRoute(s, 'coordinator', { provider: 'anthropic', modelId: 'claude-sonnet-4-6' });
  const threadRow = coordinatorThreadRow(s.svc, ensureChief(s.svc, s.team.id));
  const deps: MachineDeps = {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
  };
  return { s, deps, threadId: threadRow.id };
}

function step(id: string, threadId: string, createdAt: number): StepRow {
  return {
    id,
    buildId: threadId,
    kind: 'chief',
    machineId: null,
    status: 'claimed',
    archiveStop: null,
    stallState: null,
    sessionId: null,
    checkpointCommit: null,
    claimedAt: createdAt + 1,
    lastHeartbeatAt: null,
    lastProgressAt: null,
    finishedAt: null,
    prompt: '画一张发布流程图',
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
    claimCount: 1,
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

function reply(s: TestServer, threadId: string, id: string, text: string, createdAt: number) {
  s.db
    .insert(chiefMessage)
    .values({ id, threadId, role: 'assistant', content: [{ type: 'text', text }], createdAt })
    .run();
}

async function diagramPages(s: TestServer, threadId: string): Promise<DesignPageRecord[]> {
  const res = await s.app.request(`/api/threads/${threadId}/design`);
  expect(res.status).toBe(200);
  const { pages } = (await res.json()) as { pages: DesignPageRecord[] };
  return pages.filter((page) => page.kind === 'diagram');
}

async function fileText(s: TestServer, attachmentId: string): Promise<string> {
  const res = await s.app.request(`/api/attachments/${attachmentId}`);
  expect(res.status).toBe(200);
  return res.text();
}

describe('a Mermaid diagram in a Coordinator reply', () => {
  test('becomes a diagram file in that thread once the turn ends, one file per distinct diagram', async () => {
    const { s, deps, threadId } = world();
    const at = Date.now() - 5_000;
    reply(
      s,
      threadId,
      'chief-msg-step-a',
      `发布流程如下：\n\n\`\`\`mermaid\n${FLOW}\n\`\`\`\n\n顺序：\n\n~~~mermaid\n${SEQUENCE}\n~~~\n\n再看一遍：\n\n\`\`\`mermaid\n${FLOW}\n\`\`\``,
      at + 10,
    );

    settleCoordinatorTurn(deps, step('step-a', threadId, at), { status: 'success' });
    settleCoordinatorTurn(deps, step('step-a', threadId, at), { status: 'success' });

    const pages = await diagramPages(s, threadId);
    expect(pages.map((page) => page.fileName).sort()).toEqual(
      [replyDiagramFileName(FLOW), replyDiagramFileName(SEQUENCE)].sort(),
    );
    const flow = pages.find((page) => page.fileName === replyDiagramFileName(FLOW));
    expect(flow).toMatchObject({ versionCount: 1, current: { seq: 1, source: 'agent' } });
    expect(await fileText(s, flow?.current.attachmentId ?? '')).toBe(`${FLOW}\n`);
  });

  test('a reply written before this change gets its file from the one-time backfill', async () => {
    const { s, deps, threadId } = world();
    reply(
      s,
      threadId,
      'chief-msg-old',
      `旧回复：\n\n\`\`\`mermaid\n${FLOW}\n\`\`\``,
      Date.now() - 60_000,
    );

    expect(backfillReplyDiagrams(deps)).toBe(1);
    expect(backfillReplyDiagrams(deps)).toBe(0);

    const pages = await diagramPages(s, threadId);
    expect(pages.map((page) => page.fileName)).toEqual([replyDiagramFileName(FLOW)]);
  });

  test('an edit saved from the panel becomes the next version, and a blank one is refused', async () => {
    const { s, deps, threadId } = world();
    const at = Date.now() - 5_000;
    reply(s, threadId, 'chief-msg-step-b', `\`\`\`mermaid\n${FLOW}\n\`\`\``, at + 10);
    settleCoordinatorTurn(deps, step('step-b', threadId, at), { status: 'success' });
    const fileName = replyDiagramFileName(FLOW);
    const versions = `/api/threads/${threadId}/design/${encodeURIComponent(fileName)}/versions`;
    const edited = `${FLOW}\n  C --> D[健康检查]`;

    const blank = await s.app.request(versions, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '   \n' }),
    });
    expect(blank.status).toBe(400);
    const res = await s.app.request(versions, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: edited }),
    });

    expect(res.status).toBe(201);
    const saved = (await res.json()) as DesignVersionRecord;
    expect(saved).toMatchObject({ fileName, seq: 2, source: 'user' });
    expect(await fileText(s, saved.attachmentId)).toBe(edited);
    const [page] = await diagramPages(s, threadId);
    expect(page).toMatchObject({ versionCount: 2, current: { id: saved.id } });
  });
});

describe('a Mermaid diagram in a task reply', () => {
  test('becomes a diagram file in that task once the worker turn ends', async () => {
    const { s } = world();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.homeDir, 'streams') });
    const research = ensureResearchProject(s.db, s.team.id);
    const workerSession = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
    });
    const now = Date.now();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-diagram',
        teamId: s.team.id,
        projectId: research.id,
        title: '画发布流程',
        spec: '画一张发布流程图',
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: workerSession.id,
      })
      .run();
    await store.append({
      sessionId: workerSession.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now + 1,
          kind: 'assistant',
          payload: { text: '发布流程如下：\n\n```mermaid\n' },
        },
        { oarSeq: 1, at: now + 2, kind: 'assistant', payload: { text: `${FLOW}\n\`\`\`` } },
      ],
    });

    await syncOarWorkerTodoStatus(
      {
        db: s.db,
        hub: s.hub,
        convHub: s.convHub,
        user: s.user,
        store,
        attachmentsDir: s.attachmentsDir,
      },
      { id: workerSession.id, teamId: s.team.id, kind: 'worker' },
      'completed',
    );

    const res = await s.app.request('/api/todos/todo-diagram/design');
    expect(res.status).toBe(200);
    const { pages } = (await res.json()) as { pages: DesignPageRecord[] };
    const diagram = pages.find((page) => page.kind === 'diagram');
    expect(diagram?.fileName).toBe(replyDiagramFileName(FLOW));
    expect(await fileText(s, diagram?.current.attachmentId ?? '')).toBe(`${FLOW}\n`);
  });
});
