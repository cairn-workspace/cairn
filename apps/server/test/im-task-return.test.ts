import type { TaskRequest } from '@cairn/shared';
import { desc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  chiefMessage,
  coordinatorInput,
  imConnection,
  imTurnOrigin,
  project,
  todo,
} from '../src/db/schema.js';
import { createImService, type ImService } from '../src/integrations/im/core.js';
import { setImRuntime } from '../src/integrations/im/runtime.js';
import type {
  ImAdapter,
  ImConnectionHandlers,
  ImInboundMessage,
  ImOutboundMessage,
} from '../src/integrations/im/types.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { createAutonomousTodo, getTodo } from '../src/runtime/tasks/todos.js';
import { finishCoordinatorTurn } from '../src/services/coordinator/coordinator-steps.js';
import { addChiefWatch, triggerChiefWakes } from '../src/services/coordinator/service.js';
import { enqueueOwnershipWake } from '../src/services/coordinator/wakes.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer;
let service: ImService;
let handlers: ImConnectionHandlers | null;
let sent: ImOutboundMessage[];
const live = (): ImConnectionHandlers | null => handlers;

const adapter: ImAdapter = {
  platform: 'wechat',
  check: async () => ({ ok: true, accountLabel: 'WeChat test' }),
  connect: async (_fields, h) => {
    handlers = h;
    return {
      send: async (msg) => {
        sent.push(msg);
      },
      stop: async () => {},
    };
  },
};

let seq = 0;
const inbound = (text: string): ImInboundMessage => {
  seq += 1;
  return {
    chat: { key: 'owner-chat', kind: 'direct', title: null },
    sender: { id: 'owner', name: 'Owner' },
    text,
    images: [],
    files: [],
    messageId: `wx-${seq}`,
    mentioned: false,
  };
};

const machineDeps = () => ({
  db: s.db,
  hub: s.hub,
  machineHub: s.machineHub,
  convHub: s.convHub,
  box: s.secretBox,
  user: s.user,
  reposDir: s.reposDir,
  attachmentsDir: s.attachmentsDir,
  skillsDir: s.skillsDir,
  githubFetch: s.svc.githubFetch,
});

beforeEach(async () => {
  s = bootServer({ vapidKeys: null });
  handlers = null;
  sent = [];
  service = createImService({
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    convHub: s.convHub,
    box: s.secretBox,
    user: s.user,
    env: {
      fetch: (() => Promise.reject(new Error('offline'))) as typeof fetch,
      now: () => Date.now(),
      sleep: async () => {},
      connectSocket: () => {
        throw new Error('offline');
      },
    },
    attachmentsDir: s.attachmentsDir,
    reposDir: s.reposDir,
    adapters: { wechat: adapter },
  });
  setImRuntime(service.runtime);
  await service.createConnection(s.team.id, 'wechat', { token: 't', ilinkBotId: 'b' });
  live()?.onMessage(inbound('hi'));
  const request = service.listPairingRequests(s.team.id)[0];
  if (request === undefined) throw new Error('expected a pairing request');
  await service.decidePairingRequest(s.team.id, request.id, 'approved');
  await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(1));
  sent.splice(0);
  s.db.delete(coordinatorInput).run();
  s.db.insert(project).values({ id: 'proj-research', teamId: s.team.id, name: '调研' }).run();
});

afterEach(async () => {
  setImRuntime(null);
  await service.shutdown();
});

type TurnInput = typeof coordinatorInput.$inferSelect;

const latestTurnInput = (): TurnInput =>
  s.db.select().from(coordinatorInput).orderBy(desc(coordinatorInput.createdAt)).get()!;

function turnStepRow(row: TurnInput): Parameters<typeof finishCoordinatorTurn>[1] {
  return {
    id: row.id,
    buildId: row.threadId,
    kind: 'chief',
    status: 'claimed',
    machineId: null,
    archiveStop: null,
    stallState: null,
    sessionId: null,
    checkpointCommit: null,
    lastHeartbeatAt: null,
    lastProgressAt: null,
    prompt: row.content,
    turnOrigin: null,
    promptOrigin: null,
    scopeProjectId: null,
    ownerMessageIds: row.ownerMessageIds,
    ownerSaid: null,
    byPerson: false,
    freshSession: false,
    claimedAt: row.createdAt,
    createdAt: row.createdAt,
    finishedAt: null,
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
  };
}

function finishTurn(turnId: string): void {
  const row = s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, turnId)).get()!;
  finishCoordinatorTurn(machineDeps(), turnStepRow(row), { status: 'success' });
}

function taskCitingIm(fromIm: boolean): { todoId: string; threadId: string } {
  live()?.onMessage(inbound('在调研项目里建一个任务：查 Hermes Agent 最新版本号，做完告诉我'));
  const asking = latestTurnInput();
  const imRowId = asking.ownerMessageIds?.[0] ?? '';
  finishTurn(asking.id);
  sent.splice(0);
  const todoId = newRecordId();
  const request: TaskRequest = {
    segments: [
      {
        source: {
          kind: 'chat',
          threadId: asking.threadId,
          messageId: fromIm ? imRowId : 'web-message-1',
          span: 'whole',
        },
        author: 'owner',
        sourceRef: null,
        text: '查 Hermes Agent 最新版本号',
      },
    ],
    siblings: [],
    difficulty: null,
    titleSource: 'owner',
    titleSourceRef: null,
  };
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId: 'proj-research',
      title: '查 Hermes Agent 最新版本号',
      spec: '查 Hermes Agent 最新版本号',
      request,
      phase: 'done',
      phaseAt: nowMs(),
      seqNum: 1,
      orderIndex: 0,
      latestBuildId: null,
      lastRunAt: null,
      hasChanges: false,
      hasPlan: false,
      sourceTodo: null,
      v: 1,
      createdBy: null,
      ownerId: s.user.id,
      sourceBuildId: null,
    })
    .run();
  const record = getTodo(s.svc, todoId)!;
  addChiefWatch(s.svc, {
    teamId: s.team.id,
    todo: record,
    projectName: '调研',
    threadId: asking.threadId,
  });
  return { todoId, threadId: asking.threadId };
}

const latestWake = () => latestTurnInput();
const originOf = (stepId: string) =>
  s.db.select().from(imTurnOrigin).where(eq(imTurnOrigin.stepId, stepId)).get();

describe('a task asked for in WeChat reports back to that chat', () => {
  test('its settle wake is bound to the chat and the result text reaches it once', async () => {
    const { todoId, threadId } = taskCitingIm(true);
    triggerChiefWakes(s.svc, getTodo(s.svc, todoId)!, 'done');
    const wake = latestWake();
    expect(originOf(wake.id)).toMatchObject({ chatKey: 'owner-chat', senderId: 'owner' });
    s.db
      .insert(chiefMessage)
      .values({
        id: `reply-${wake.id}`,
        threadId,
        role: 'assistant',
        content: 'Hermes Agent 最新稳定版是 v0.23.6。',
        projectId: null,
        createdAt: nowMs() + 5,
      })
      .run();
    finishTurn(wake.id);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent.map((m) => m.text)).toEqual(['Hermes Agent 最新稳定版是 v0.23.6。']);
    expect(sent[0]?.chatKey).toBe('owner-chat');
  });

  test('its failed wake is bound to the chat too', () => {
    const { todoId } = taskCitingIm(true);
    const wakeId = enqueueOwnershipWake(s.svc, { id: todoId }, 'failed');
    expect(originOf(wakeId!)).toMatchObject({ chatKey: 'owner-chat' });
  });

  test('a task asked for on the web is not bound to any chat', () => {
    const { todoId } = taskCitingIm(false);
    triggerChiefWakes(s.svc, getTodo(s.svc, todoId)!, 'done');
    expect(originOf(latestWake().id)).toBeUndefined();
  });

  test('a task asked for on the web that also quotes a WeChat message is not bound', () => {
    const { todoId } = taskCitingIm(true);
    const record = getTodo(s.svc, todoId)!;
    const imSegment = record.request!.segments[0]!;
    s.db
      .update(todo)
      .set({
        request: {
          ...record.request!,
          segments: [
            imSegment,
            {
              ...imSegment,
              source: {
                ...imSegment.source,
                messageId: 'web-message-2',
              } as typeof imSegment.source,
              text: 'do the one I mentioned in WeChat',
            },
          ],
        },
      })
      .where(eq(todo.id, todoId))
      .run();
    triggerChiefWakes(s.svc, getTodo(s.svc, todoId)!, 'done');
    expect(originOf(latestWake().id)).toBeUndefined();
  });

  test('a WeChat message sent while its task wake waits gets its own turn', () => {
    const { todoId } = taskCitingIm(true);
    triggerChiefWakes(s.svc, getTodo(s.svc, todoId)!, 'done');
    const wake = latestWake();
    expect(wake.state).toBe('pending');
    live()?.onMessage(inbound('还有一件事：顺便看看 OpenClaw'));
    const wakeAfter = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.id, wake.id))
      .get()!;
    expect(wakeAfter.content).not.toContain('OpenClaw');
    const own = s.db
      .select()
      .from(coordinatorInput)
      .all()
      .filter((row) => row.content.includes('OpenClaw'));
    expect(own).toHaveLength(1);
    expect(own[0]?.id).not.toBe(wake.id);
  });

  test('a deleted connection leaves the wake unbound', async () => {
    const { todoId } = taskCitingIm(true);
    const conn = s.db.select().from(imConnection).get()!;
    await service.deleteConnection(s.team.id, conn.id);
    triggerChiefWakes(s.svc, getTodo(s.svc, todoId)!, 'done');
    expect(originOf(latestWake().id)).toBeUndefined();
  });

  test('citing the turn prompt row creates the task from the WeChat message it carried', () => {
    live()?.onMessage(inbound('在调研项目里建一个任务：查 Hermes Agent 最新版本号'));
    const asking = latestTurnInput();
    const imRowId = asking.ownerMessageIds?.[0] ?? '';
    expect(imRowId).toMatch(/^im-wechat-/);
    const text = '在调研项目里建一个任务：查 Hermes Agent 最新版本号';
    const created = createAutonomousTodo(s.svc, {
      teamId: s.team.id,
      projectId: 'proj-research',
      title: '查 Hermes Agent 最新版本号',
      spec: text,
      createdBy: null,
      ownerId: s.user.id,
      request: {
        segments: [
          {
            source: { kind: 'chat', threadId: asking.threadId, messageId: imRowId, span: 'whole' },
            author: 'owner',
            sourceRef: null,
            text,
          },
        ],
        siblings: [],
        difficulty: null,
        titleSource: 'owner',
        titleSourceRef: null,
      },
    });
    expect(created.projectId).toBe('proj-research');
    expect(created.request?.segments.map((segment) => segment.source)).toEqual([
      { kind: 'chat', threadId: asking.threadId, messageId: imRowId, span: 'whole' },
    ]);
    expect(created.request?.segments[0]?.text).toBe(
      '在调研项目里建一个任务：查 Hermes Agent 最新版本号',
    );
  });
});
