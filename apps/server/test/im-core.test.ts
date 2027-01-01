import { serverText } from '@cairn/shared';
import { and, asc, desc, eq, like, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  actionProposal,
  attachment,
  chiefMessage,
  coordinatorInput,
  externalEffect,
  imConnection,
  imPairingRequest,
  imTurnOrigin,
  notification,
  project,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { createImService, type ImService } from '../src/integrations/im/core.js';
import { ImSendError } from '../src/integrations/im/errors.js';
import { setImRuntime } from '../src/integrations/im/runtime.js';
import type {
  ImAdapter,
  ImCardMessageRef,
  ImConnectionHandlers,
  ImEnv,
  ImInboundMessage,
  ImOutboundMessage,
} from '../src/integrations/im/types.js';
import { notifyChiefMessage } from '../src/integrations/notifications/notifications.js';
import { nowMs } from '../src/lib/ids.js';
import { upsertChiefRow } from '../src/machines/machine-deps.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { executeAction } from '../src/runtime/actions/action-registry.js';
import {
  EFFECT_CLAIM_STALE_MS,
  effectDedupeKey,
  effectRegistry,
  reconcileEffects,
  recordEffect,
  runEffectRow,
} from '../src/runtime/actions/external-effects.js';
import { endingText, proposeAction } from '../src/runtime/actions/proposal-store.js';
import { askQuestionContentOf } from '../src/runtime/coordinator/coordinator-question-store.js';
import {
  announceQuestion,
  answerQuestion,
  createOrGetQuestion,
} from '../src/runtime/coordinator/coordinator-questions.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

let s: TestServer;
let service: ImService;
let slept: number[];

interface FakeSession {
  fields: Record<string, string>;
  handlers: ImConnectionHandlers;
  sent: ImOutboundMessage[];
  settledCards: { ref: ImCardMessageRef; summary: string }[];
  sendCount: number;
  stopped: boolean;
  failWith: ImSendError | null;
  onSend?: (msg: ImOutboundMessage) => Promise<void>;
}

const sessions: FakeSession[] = [];

const adapter: ImAdapter = {
  platform: 'slack',
  check: async (fields) =>
    fields.botToken === 'bad-token'
      ? { ok: false, reason: 'slack refused the token' }
      : { ok: true, accountLabel: 'Cairn HQ' },
  connect: async (fields, handlers, _env) => {
    const session: FakeSession = {
      fields,
      handlers,
      sent: [],
      settledCards: [],
      sendCount: 0,
      stopped: false,
      failWith: null,
    };
    sessions.push(session);
    return {
      send: async (msg) => {
        session.sendCount += 1;
        if (session.onSend !== undefined) {
          await session.onSend(msg);
          return;
        }
        if (session.failWith !== null) throw session.failWith;
        session.sent.push(msg);
      },
      settleCard: async (ref, summary) => {
        session.settledCards.push({ ref, summary });
      },
      stop: async () => {
        session.stopped = true;
      },
    };
  },
};

const wechatSessions: FakeSession[] = [];
const wechatWaits = new Map<
  string,
  { status: 'pending' | 'expired' } | { status: 'done'; fields: Record<string, string> }
>();
let wechatLoginSeq = 0;

const wechatAdapterFake: ImAdapter = {
  platform: 'wechat',
  check: async (fields) =>
    fields.token === 'bad-token'
      ? { ok: false, reason: 'missing iLink bot token' }
      : { ok: true, accountLabel: `WeChat ${fields.ilinkBotId ?? 'bot'}` },
  connect: async (fields, handlers, _env) => {
    const session: FakeSession = {
      fields,
      handlers,
      sent: [],
      settledCards: [],
      sendCount: 0,
      stopped: false,
      failWith: null,
    };
    wechatSessions.push(session);
    return {
      send: async (msg) => {
        session.sendCount += 1;
        if (session.onSend !== undefined) {
          await session.onSend(msg);
          return;
        }
        if (session.failWith !== null) throw session.failWith;
        session.sent.push(msg);
      },
      stop: async () => {
        session.stopped = true;
      },
    };
  },
  loginStart: async (env) => {
    wechatLoginSeq += 1;
    return {
      loginId: `wx_test_${wechatLoginSeq}`,
      qr: 'https://ilink.example/q/ABC',
      expiresAt: env.now() + 300_000,
    };
  },
  loginWait: async (loginId) => wechatWaits.get(loginId) ?? { status: 'pending' },
};

const env = (): ImEnv => ({
  fetch: (() => Promise.reject(new Error('offline'))) as typeof fetch,
  now: () => Date.now(),
  sleep: async (ms) => {
    slept.push(ms);
  },
  connectSocket: () => {
    throw new Error('offline');
  },
});

let messageSeq = 0;
const inbound = (senderId: string, text = 'hi', chatKey = '777'): ImInboundMessage => {
  messageSeq += 1;
  return {
    chat: { key: chatKey, kind: 'direct', title: null },
    sender: { id: senderId, name: 'Ian' },
    text,
    images: [],
    files: [],
    messageId: `tg-msg-${messageSeq}`,
    mentioned: false,
  };
};

const pairingRequests = () => s.db.select().from(imPairingRequest).all();
const connRow = () => s.db.select().from(imConnection).all()[0];
type TurnInput = typeof coordinatorInput.$inferSelect;

// The legacy `step` table is retired: a chief turn now lives as a `coordinator_input` row.
// Keep the historical field names the IM tests read from a turn.
const turnStatus = new Map<string, string>();
const turnClaimedAt = new Map<string, number>();

const toTurn = (row: TurnInput) => ({
  ...row,
  buildId: row.threadId,
  kind: 'chief',
  status: turnStatus.get(row.id) ?? (row.state === 'consumed' ? 'claimed' : 'pending'),
  prompt: row.content,
  claimedAt: turnClaimedAt.get(row.id) ?? (row.state === 'consumed' ? row.createdAt : null),
  freshSession: true,
  finishedAt: null,
  ownerSaid: null,
  holdReason: null,
});

type Turn = ReturnType<typeof toTurn>;

const allTurnInputs = () => s.db.select().from(coordinatorInput).all();
const allChiefTurns = (): Turn[] => allTurnInputs().map(toTurn);
const latestChiefStep = (): Turn => {
  const row = s.db
    .select()
    .from(coordinatorInput)
    .orderBy(desc(coordinatorInput.createdAt))
    .all()[0];
  if (row === undefined) throw new Error('expected a chief turn');
  return toTurn(row);
};
const stepById = (id: string): Turn => {
  const row = s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, id)).get();
  if (row === undefined) throw new Error(`expected turn ${id}`);
  return toTurn(row);
};
const claimTurn = (id: string, patch: { ownerMessageIds?: string[] } = {}): void => {
  turnStatus.set(id, 'claimed');
  turnClaimedAt.set(id, nowMs());
  s.db
    .update(coordinatorInput)
    .set({
      state: 'consumed',
      entryId: `entry-${id}`,
      ...(patch.ownerMessageIds === undefined ? {} : { ownerMessageIds: patch.ownerMessageIds }),
    })
    .where(eq(coordinatorInput.id, id))
    .run();
};
const settleTurn = (id: string, status = 'done'): void => {
  turnStatus.set(id, status);
};
const markTurnFailed = (id: string): void => {
  turnStatus.set(id, 'failed');
};
const firstPairingRequest = () => {
  const row = pairingRequests()[0];
  if (row === undefined) throw new Error('expected a pairing request');
  return row;
};

let adapters: Partial<Record<'slack' | 'wechat', ImAdapter>>;

beforeEach(() => {
  s = bootServer({ vapidKeys: null });
  slept = [];
  sessions.length = 0;
  wechatSessions.length = 0;
  wechatWaits.clear();
  adapters = { slack: adapter };
  service = createImService({
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    convHub: s.convHub,
    box: s.secretBox,
    oarWorkers: () => oarWorkerDispatchOf(s.ctx),
    user: s.user,
    env: env(),
    attachmentsDir: s.attachmentsDir,
    reposDir: s.reposDir,
    adapters,
  });
  setImRuntime(service.runtime);
});

afterEach(() => {
  setImRuntime(null);
  void service.shutdown();
});

async function connectAndPair(senderId = '55'): Promise<void> {
  await service.createConnection(s.team.id, 'slack', {
    appToken: 'xapp-1',
    botToken: 'good-token',
  });
  const session = sessions[0];
  session?.handlers.onMessage(inbound(senderId));
  const request = firstPairingRequest();
  await service.decidePairingRequest(s.team.id, request.id, 'approved');
  await vi.waitFor(() => expect(session?.sent).toHaveLength(2));
  if (session !== undefined) {
    session.sent.splice(0);
    session.sendCount = 0;
  }
}

describe('connection lifecycle', () => {
  test('create checks credentials then starts a session', async () => {
    const record = await service.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1',
      botToken: 'good-token',
    });
    expect(record.accountLabel).toBe('Cairn HQ');
    expect(record.status).toBe('connecting');
    expect(sessions).toHaveLength(1);
  });

  test('create surfaces a refused credential and stores nothing', async () => {
    await expect(
      service.createConnection(s.team.id, 'slack', {
        appToken: 'xapp-1',
        botToken: 'bad-token',
      }),
    ).rejects.toThrow('slack refused the token');
    expect(s.db.select().from(imConnection).all()).toHaveLength(0);
  });

  test('delete stops the session and removes the row', async () => {
    const record = await service.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1',
      botToken: 'good-token',
    });
    await service.deleteConnection(s.team.id, record.id);
    expect(sessions[0]?.stopped).toBe(true);
    expect(s.db.select().from(imConnection).all()).toHaveLength(0);
  });
});

describe('pairing', () => {
  test('an unpaired sender gets one pending request and one reply', async () => {
    await service.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1',
      botToken: 'good-token',
    });
    const session = sessions[0];
    session?.handlers.onMessage(inbound('55', 'hello?'));
    session?.handlers.onMessage(inbound('55', 'are you there?'));
    await vi.waitFor(() => expect(session?.sent).toHaveLength(1));
    const requests = pairingRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ senderId: '55', status: 'pending', chatKey: '777' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(session?.sent).toHaveLength(1);
  });

  test('approve allow-lists the sender and confirms in chat', async () => {
    await connectAndPair('55');
    const conn = connRow();
    expect(conn?.pairedSenders).toHaveLength(1);
    expect(conn?.pairedSenders[0]?.id).toBe('55');
  });

  test('reject keeps the sender unpaired', async () => {
    await service.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1',
      botToken: 'good-token',
    });
    sessions[0]?.handlers.onMessage(inbound('55'));
    const request = firstPairingRequest();
    await service.decidePairingRequest(s.team.id, request.id, 'rejected');
    sessions[0]?.handlers.onMessage(inbound('55', 'please?'));
    const steps = allChiefTurns();
    expect(steps).toHaveLength(0);
  });
});

describe('inbound turns and origin scoping', () => {
  const imRows = () =>
    s.db
      .select()
      .from(chiefMessage)
      .where(like(chiefMessage.id, 'im-%'))
      .orderBy(asc(chiefMessage.createdAt))
      .all();

  test('a paired message opens a coordinator turn with im provenance', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'what is on my plate?'));
    const stepRow = latestChiefStep();
    expect(stepRow?.prompt).toContain('provenance=im:slack:');
    expect(stepRow?.prompt).toContain('what is on my plate?');
    expect(stepRow?.freshSession).toBe(true);
  });

  test("the owner's message is a transcript row in the same thread", async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'what is on my plate?'));
    const stepRow = latestChiefStep();
    const row = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `im-slack-${stepRow.id}`))
      .get();
    expect(row).toMatchObject({
      threadId: stepRow.buildId,
      role: 'user',
      origin: 'user',
      content: 'what is on my plate?',
    });
    expect(stepRow.ownerMessageIds).toContain(row?.id);
  });

  test('/recap asks the Coordinator for the recent state of this conversation, and stays /recap on screen', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', ' /Recap '));
    const turn = latestChiefStep();
    expect(turn.prompt).toContain('什么在等对方确认');
    expect(turn.prompt).toContain('不要新建任务');
    expect(imRows().map((row) => String(row.content).trim())).toEqual(['/Recap']);
  });

  test('a message that only mentions /recap is passed on as written', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', '/recap 是什么意思'));
    const turn = latestChiefStep();
    expect(turn.prompt).toContain('/recap 是什么意思');
    expect(turn.prompt).not.toContain('什么在等对方确认');
  });

  test('two messages before the turn starts coalesce into one turn with both bubbles', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'hello?'));
    sessions[0]?.handlers.onMessage(inbound('55', 'are you there?'));
    const turns = allChiefTurns();
    expect(turns).toHaveLength(1);
    expect(imRows().map((row) => row.content)).toEqual(['hello?', 'are you there?']);
    expect(turns[0]?.ownerMessageIds).toEqual(imRows().map((row) => row.id));
    expect(turns[0]?.prompt).toContain('hello?');
    expect(turns[0]?.prompt).toContain('are you there?');
    expect(turns[0]?.prompt).toContain('这不是后台事件');
  });

  test('a caption after a photo joins the photo turn', async () => {
    await connectAndPair('55');
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]).toString('base64');
    sessions[0]?.handlers.onMessage({
      ...inbound('55', ''),
      images: [{ name: 'photo.jpg', mimeType: 'image/jpeg', dataBase64: jpeg }],
    });
    sessions[0]?.handlers.onMessage(inbound('55', 'what is in this photo?'));
    const turns = allChiefTurns();
    expect(turns).toHaveLength(1);
    expect(turns[0]?.prompt).toContain('what is in this photo?');
  });

  test('an inbound photo shows on the owner row as an attachment', async () => {
    await connectAndPair('55');
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]).toString('base64');
    sessions[0]?.handlers.onMessage({
      ...inbound('55', 'see this'),
      images: [{ name: 'photo.jpg', mimeType: 'image/jpeg', dataBase64: jpeg }],
    });
    const stored = s.db.select().from(attachment).all()[0];
    const [row] = imRows();
    expect(row?.content).toBe(`![photo.jpg](attachment:${stored?.storageKey})\nsee this`);
  });

  test('the finished turn replies to the origin chat only', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'ping'));
    const stepRow = latestChiefStep();
    claimTurn(stepRow.id);
    upsertChiefRow(
      { db: s.db, convHub: s.convHub },
      {
        id: 'asst-1',
        threadId: stepRow.buildId,
        role: 'assistant',
        content: 'pong',
        createdAt: nowMs() + 1,
      },
    );
    settleTurn(stepRow.id);
    service.runtime.turnFinished(stepById(stepRow.id));
    await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));
    expect(sessions[0]?.sent[0]).toMatchObject({ chatKey: '777', text: 'pong' });
  });

  test('a turn touched by another source goes to mixed and never sends', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'ping'));
    const stepRow = latestChiefStep();
    claimTurn(stepRow.id, { ownerMessageIds: ['web-msg-1'] });
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-2',
        threadId: stepRow.buildId,
        role: 'assistant',
        content: 'web and im mixed reply',
        createdAt: nowMs() + 1,
      },
    );
    settleTurn(stepRow.id);
    service.runtime.turnFinished(stepById(stepRow.id));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sessions[0]?.sent).toHaveLength(0);
  });

  test('a mid-turn notify_user reaches only the origin chat', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'long task'));
    const stepRow = latestChiefStep();
    claimTurn(stepRow.id);
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId: stepRow.buildId,
        message: 'working on it',
        agent: { name: 'Coordinator', avatarUrl: null },
      },
    );
    await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));
    expect(sessions[0]?.sent[0]?.text).toBe('working on it');
  });

  test('a notice while the origin turn is still queued sends nothing', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'pending task'));
    const stepRow = latestChiefStep();
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId: stepRow.buildId,
        message: 'too early',
        agent: { name: 'Coordinator', avatarUrl: null },
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sessions[0]?.sent).toHaveLength(0);
  });
});

describe('direct /to #N follow-ups', () => {
  test('a /to #N follow-up to a stopped task resumes its OAR worker instead of relaying a retired-queue error', async () => {
    await connectAndPair('55');
    const machineId = insertMachine(s, { name: 'im-followup-runner' });
    const runnerEvents: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      runnerEvents.push(event);
    });
    const now = nowMs();
    s.db
      .insert(project)
      .values({
        id: 'project-im-followup',
        name: 'im-followup',
        teamId: s.team.id,
        repoKind: 'local',
        localPath: '/tmp/im-followup',
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-im-followup',
        teamId: s.team.id,
        projectId: 'project-im-followup',
        title: 'Stopped from the chat app',
        spec: 'Tidy the release notes',
        phase: 'stopped',
        phaseAt: now,
        seqNum: 4,
        latestBuildId: 'session-im-followup',
      })
      .run();
    s.db
      .insert(sessionTable)
      .values({
        id: 'session-im-followup',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        machineId,
        status: 'failed',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    try {
      sessions[0]?.handlers.onMessage(inbound('55', '/to #4 继续'));
      await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));

      const reply = sessions[0]?.sent[0]?.text ?? '';
      expect(reply).not.toContain('legacy step');
      expect(reply).toBe('✓ #4 (new-turn)');
      expect(runnerEvents).toEqual([
        expect.objectContaining({
          type: 'oar.worker',
          sessionId: 'session-im-followup',
          runEpoch: 2,
          prompt: '继续',
        }),
      ]);
      expect(allChiefTurns()).toHaveLength(0);
    } finally {
      release();
    }
  });
});

describe('restart and send queue', () => {
  test('a restarted service still answers the origin chat', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'ping'));
    const stepRow = latestChiefStep();
    claimTurn(stepRow.id);
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-3',
        threadId: stepRow.buildId,
        role: 'assistant',
        content: 'durable reply',
        createdAt: nowMs() + 1,
      },
    );
    await service.shutdown();
    const restarted = createImService({
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      box: s.secretBox,
      oarWorkers: () => oarWorkerDispatchOf(s.ctx),
      user: s.user,
      env: env(),
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
      adapters: { slack: adapter },
    });
    settleTurn(stepRow.id);
    restarted.runtime.turnFinished(stepById(stepRow.id));
    await restarted.resume();
    await vi.waitFor(() => {
      expect(
        sessions.flatMap((session) => session.sent).some((m) => m.text === 'durable reply'),
      ).toBe(true);
    });
  });

  test('a replayed inbound message is deduped durably across restarts', async () => {
    await connectAndPair('55');
    const msg = inbound('55', 'ping');
    sessions[0]?.handlers.onMessage(msg);
    sessions[0]?.handlers.onMessage(msg);
    await service.shutdown();
    const restarted = createImService({
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      box: s.secretBox,
      user: s.user,
      env: env(),
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
      adapters: { slack: adapter },
    });
    await restarted.resume();
    sessions[sessions.length - 1]?.handlers.onMessage(msg);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(allChiefTurns()).toHaveLength(1);
  });

  test('a send queued while the session is offline drains on reconnect once', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'ping'));
    const stepRow = latestChiefStep();
    claimTurn(stepRow.id);
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-3b',
        threadId: stepRow.buildId,
        role: 'assistant',
        content: 'offline reply',
        createdAt: nowMs() + 1,
      },
    );
    await service.shutdown();
    const restarted = createImService({
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      box: s.secretBox,
      user: s.user,
      env: env(),
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
      adapters: { slack: adapter },
    });
    settleTurn(stepRow.id);
    restarted.runtime.turnFinished(stepById(stepRow.id));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sessions[sessions.length - 1]?.sent ?? []).toHaveLength(0);
    await restarted.resume();
    await vi.waitFor(() => {
      const sent = sessions.flatMap((session) => session.sent);
      expect(sent.filter((msg) => msg.text === 'offline reply')).toHaveLength(1);
    });
    const delivered = s.db
      .select()
      .from(externalEffect)
      .where(and(eq(externalEffect.kind, 'im-send'), eq(externalEffect.state, 'delivered')))
      .all();
    expect(delivered.length).toBeGreaterThan(0);
  });

  const restartWith = (overrides: Partial<ImEnv> = {}) =>
    createImService({
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      box: s.secretBox,
      user: s.user,
      env: { ...env(), ...overrides },
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
      adapters: { slack: adapter },
    });
  const finishTurnWith = (target: ImService, content: string) => {
    sessions.at(-1)?.handlers.onMessage(inbound('55', `ask for ${content}`));
    const stepRow = latestChiefStep();
    claimTurn(stepRow.id);
    upsertChiefRow(
      { db: s.db },
      {
        id: `asst-${content}`,
        threadId: stepRow.buildId,
        role: 'assistant',
        content,
        createdAt: nowMs() + 1,
      },
    );
    settleTurn(stepRow.id);
    target.runtime.turnFinished(stepById(stepRow.id));
  };
  const imEffect = (text: string) =>
    s.db
      .select()
      .from(externalEffect)
      .where(eq(externalEffect.kind, 'im-send'))
      .all()
      .find((row) => (row.payload as { text: string }).text === text);
  const sentTexts = () => sessions.flatMap((session) => session.sent).map((msg) => msg.text);

  test('a server that dies while it waits to try again sends the message after the restart', async () => {
    await connectAndPair('55');
    await service.shutdown();
    // This server never wakes from its first back-off: it was killed there.
    const killed = restartWith({ sleep: () => new Promise<void>(() => {}) });
    await killed.resume();
    const down = sessions.at(-1);
    if (down === undefined) throw new Error('expected a session');
    down.failWith = new ImSendError('retry', 'socket hang up');
    finishTurnWith(killed, 'the report');
    await vi.waitFor(() => expect(down.sendCount).toBe(1));
    await vi.waitFor(() =>
      expect(imEffect('the report')).toMatchObject({
        state: 'pending',
        lastError: 'socket hang up',
      }),
    );
    expect(imEffect('the report')?.dueAt).toBeGreaterThan(nowMs() + 4_000);

    s.db
      .update(externalEffect)
      .set({ dueAt: nowMs() - 1 })
      .run();
    const restarted = restartWith();
    await restarted.resume();
    await vi.waitFor(() => expect(sentTexts()).toContain('the report'));
    expect(sentTexts().filter((text) => text === 'the report')).toHaveLength(1);
    expect(imEffect('the report')).toMatchObject({ state: 'delivered' });
    await restarted.shutdown();
  });

  test('a send cut off in flight is reported in its chat once and never sent again', async () => {
    await connectAndPair('55');
    const session = sessions[0];
    if (session === undefined) throw new Error('expected a session');
    session.onSend = async (msg) => {
      if (msg.text === 'cut off') return new Promise<void>(() => {});
      session.sent.push(msg);
    };
    finishTurnWith(service, 'cut off');
    await vi.waitFor(() => expect(imEffect('cut off')).toMatchObject({ state: 'sending' }));
    await service.shutdown();

    const restarted = restartWith();
    await restarted.resume();
    const later = nowMs() + EFFECT_CLAIM_STALE_MS + 1;
    await reconcileEffects(s.db, effectRegistry, later);
    await reconcileEffects(s.db, effectRegistry, later + EFFECT_CLAIM_STALE_MS);
    await vi.waitFor(() => expect(sessions.at(-1)?.sent).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(imEffect('cut off')).toMatchObject({ state: 'interrupted' });
    expect(sentTexts()).toHaveLength(1);
    expect(sentTexts()[0]).toBe(
      serverText(s.user.locale ?? 'zh', 'im_send_unconfirmed', { text: 'cut off' }),
    );
    await restarted.shutdown();
  });

  test('an outward-acted im send is never re-run when the turn finishes twice', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'ping'));
    const stepRow = latestChiefStep();
    claimTurn(stepRow.id);
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-3c',
        threadId: stepRow.buildId,
        role: 'assistant',
        content: 'exactly once',
        createdAt: nowMs() + 1,
      },
    );
    settleTurn(stepRow.id);
    service.runtime.turnFinished(stepById(stepRow.id));
    await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));
    service.runtime.turnFinished(stepById(stepRow.id));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sessions[0]?.sent.filter((msg) => msg.text === 'exactly once')).toHaveLength(1);
  });

  test('retry-class sends back off and then surface as failed', async () => {
    await connectAndPair('55');
    const session = sessions[0];
    session!.failWith = new ImSendError('retry', 'boom');
    sessions[0]?.handlers.onMessage(inbound('55', 'ping'));
    const stepRow = latestChiefStep();
    claimTurn(stepRow.id);
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-4',
        threadId: stepRow.buildId,
        role: 'assistant',
        content: 'will fail',
        createdAt: nowMs() + 1,
      },
    );
    settleTurn(stepRow.id);
    service.runtime.turnFinished(stepById(stepRow.id));
    await vi.waitFor(() =>
      expect(service.listConnections(s.team.id)[0]?.lastSendError).toBe('boom'),
    );
    expect(session?.sendCount).toBe(4);
    expect(slept).toEqual([5000, 10000, 20000]);
  });

  test('permanent-class sends fail once and surface on the record', async () => {
    await service.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1',
      botToken: 'good-token',
    });
    const session = sessions[0];
    session!.failWith = new ImSendError('permanent', 'gone');
    session!.handlers.onMessage(inbound('99', 'ping'));
    await vi.waitFor(() =>
      expect(service.listConnections(s.team.id)[0]?.lastSendError).toBe('gone'),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session?.sendCount).toBe(1);
  });

  test('drop-class sends vanish quietly without a recorded error', async () => {
    await service.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1',
      botToken: 'good-token',
    });
    const session = sessions[0];
    session!.failWith = new ImSendError('drop', 'nothing to do');
    session!.handlers.onMessage(inbound('99', 'ping'));
    await vi.waitFor(() => expect(session?.sendCount).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session?.sendCount).toBe(1);
    expect(service.listConnections(s.team.id)[0]?.lastSendError).toBeNull();
  });

  test('an auth-expired send marks the connection expired', async () => {
    await connectAndPair('55');
    const session = sessions[0];
    session!.failWith = new ImSendError('permanent', 'Unauthorized', { authExpired: true });
    sessions[0]?.handlers.onMessage(inbound('55', 'ping'));
    const stepRow = latestChiefStep();
    claimTurn(stepRow.id);
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-5',
        threadId: stepRow.buildId,
        role: 'assistant',
        content: 'undeliverable',
        createdAt: nowMs() + 1,
      },
    );
    settleTurn(stepRow.id);
    service.runtime.turnFinished(stepById(stepRow.id));
    await vi.waitFor(() => {
      expect(connRow()?.status).toBe('expired');
    });
  });
});

describe('cards, actions and attachments', () => {
  const claimImStep = async (text: string) => {
    sessions[0]?.handlers.onMessage(inbound('55', text));
    const stepRow = latestChiefStep();
    claimTurn(stepRow.id);
    return stepRow;
  };

  const tap = (value: string, senderId = '55', messageId = 'cq:1') => {
    sessions[0]?.handlers.onAction?.({
      chat: { key: '777', kind: 'direct', title: null },
      sender: { id: senderId, name: 'Ian' },
      value,
      messageId,
    });
  };

  const questionCard = async (threadId: string, requestId: string) => {
    createOrGetQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        threadId,
        requestId,
        questions: [
          {
            header: '选择',
            question: 'Pick one?',
            options: [{ label: 'A' }, { label: 'B' }],
          },
        ],
        askedFor: [],
      },
    );
    await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));
  };

  test('a pending question card reaches the chat with tap buttons', async () => {
    await connectAndPair('55');
    const stepRow = await claimImStep('pick something');
    await questionCard(stepRow.buildId, 'q-1');
    const sent = sessions[0]?.sent[0];
    expect(sent?.text).toContain('Pick one?');
    expect(sent?.buttons).toEqual([
      [
        { label: 'A', value: 'imcb:q-1:0' },
        { label: 'B', value: 'imcb:q-1:1' },
      ],
    ]);
  });

  test('a pending question card lists each option description after its label', async () => {
    await connectAndPair('55');
    const stepRow = await claimImStep('pick something');
    createOrGetQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        threadId: stepRow.buildId,
        requestId: 'q-desc',
        questions: [
          {
            header: '选择',
            question: 'Pick one?',
            options: [
              { label: 'A', description: 'the safe choice' },
              { label: 'B' },
              { label: 'C', description: '   ' },
            ],
          },
        ],
        askedFor: [],
      },
    );
    await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));
    expect(sessions[0]?.sent[0]?.text).toBe('Pick one?\n\n1. A — the safe choice\n2. B\n3. C');
    expect(sessions[0]?.sent[0]?.buttons).toEqual([
      [
        { label: 'A', value: 'imcb:q-desc:0' },
        { label: 'B', value: 'imcb:q-desc:1' },
        { label: 'C', value: 'imcb:q-desc:2' },
      ],
    ]);
  });

  test('tapping a button answers a parked question and the resumed turn replies in chat', async () => {
    seedRoute(s, 'coordinator');
    await connectAndPair('55');
    const stepRow = await claimImStep('pick something');
    await questionCard(stepRow.buildId, 'q-2');
    const card = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'q-2')).get();
    const parked = { ...(JSON.parse(card?.content as string) as object), parkedAt: nowMs() };
    s.db
      .update(chiefMessage)
      .set({ content: JSON.stringify(parked) })
      .where(eq(chiefMessage.id, 'q-2'))
      .run();
    settleTurn(stepRow.id);
    sessions[0]?.sent.splice(0);

    tap('imcb:q-2:0');

    const answered = askQuestionContentOf(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'q-2')).get()?.content,
    );
    expect(answered?.status).toBe('answered');
    expect(answered?.answers).toEqual([{ header: '选择', choices: ['A'] }]);
    const resumed = s.db
      .select()
      .from(coordinatorInput)
      .where(
        and(eq(coordinatorInput.threadId, stepRow.buildId), eq(coordinatorInput.state, 'pending')),
      )
      .all()
      .map(toTurn);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.ownerMessageIds).toContain('q-2');
    expect(
      s.db
        .select()
        .from(imTurnOrigin)
        .where(eq(imTurnOrigin.stepId, resumed[0]?.id ?? ''))
        .get()?.chatKey,
    ).toBe('777');

    claimTurn(resumed[0]?.id ?? '');
    upsertChiefRow(
      { db: s.db, convHub: s.convHub },
      {
        id: 'asst-a',
        threadId: stepRow.buildId,
        role: 'assistant',
        content: 'went with A',
        createdAt: nowMs() + 1,
      },
    );
    settleTurn(resumed[0]?.id ?? '');
    service.runtime.turnFinished(stepById(resumed[0]?.id ?? ''));
    await vi.waitFor(() =>
      expect(sessions[0]?.sent.some((msg) => msg.text === 'went with A')).toBe(true),
    );
  });

  test('tapping approve on an approval card executes the proposal and unblocks the chat', async () => {
    await connectAndPair('55');
    const stepRow = await claimImStep('send the mail');
    const { proposalId } = proposeAction(s.db, {
      teamId: s.team.id,
      actionId: 'connector.gmail.send_message',
      targetId: 'mailto:ian@example.com',
      input: { to: 'mailto:ian@example.com', body: 'hi' },
      threadId: stepRow.buildId,
      scopeProjectId: null,
      card: [
        {
          header: '发送',
          question: 'Send this mail?',
          options: [{ label: '发送' }, { label: '不发' }],
        },
      ],
    });
    announceQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      stepRow.buildId,
      `approval-${proposalId}`,
    );
    await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));
    expect(sessions[0]?.sent[0]?.buttons?.[0]?.[0]?.label).toBe('发送');
    sessions[0]?.sent.splice(0);

    tap(`imcb:approval-${proposalId}:0`);

    expect(
      s.db.select().from(actionProposal).where(eq(actionProposal.id, proposalId)).get()?.status,
    ).toBe('executed');
    await vi.waitFor(() =>
      expect(sessions[0]?.sent.some((msg) => msg.text === endingText('zh', 'executed'))).toBe(true),
    );
    const wake = stepById(`wake:${proposalId}:${stepRow.buildId}`);
    expect(wake?.status).toBe('pending');
    expect(
      s.db
        .select()
        .from(imTurnOrigin)
        .where(eq(imTurnOrigin.stepId, wake?.id ?? ''))
        .get()?.senderId,
    ).toBe('55');
    const settled = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `approval-${proposalId}`))
        .get()?.content,
    );
    expect(settled?.status).toBe('answered');
  });

  test('an English approval card shows English buttons in the chat app and its approve press allows', async () => {
    await connectAndPair('55');
    const stepRow = await claimImStep('delete the demo project');
    s.db.insert(project).values({ id: 'project-en', teamId: s.team.id, name: 'Demo' }).run();
    const result = executeAction(
      { db: s.db, reposDir: s.reposDir, hub: s.hub, locale: 'en' },
      {
        id: 'project.delete',
        input: { projectId: 'project-en' },
        actor: 'coordinator',
        surface: 'coordinator',
        teamId: s.team.id,
        threadId: stepRow.buildId,
        scopeProjectId: null,
      },
    );
    expect(result.status).toBe('pending');
    if (result.status !== 'pending') return;
    announceQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      stepRow.buildId,
      `approval-${result.proposalId}`,
    );
    await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));
    expect(sessions[0]?.sent[0]?.buttons?.[0]).toEqual([
      { label: 'Approve', value: `imcb:approval-${result.proposalId}:0` },
      { label: 'Decline', value: `imcb:approval-${result.proposalId}:1` },
    ]);
    expect(s.db.select().from(project).where(eq(project.id, 'project-en')).get()).toBeDefined();

    tap(`imcb:approval-${result.proposalId}:0`);

    expect(s.db.select().from(project).where(eq(project.id, 'project-en')).get()).toBeUndefined();
    expect(
      s.db.select().from(actionProposal).where(eq(actionProposal.id, result.proposalId)).get()
        ?.status,
    ).toBe('executed');
  });

  test('a tap from an unpaired sender is ignored', async () => {
    await connectAndPair('55');
    const stepRow = await claimImStep('pick something');
    await questionCard(stepRow.buildId, 'q-3');
    sessions[0]?.sent.splice(0);
    tap('imcb:q-3:0', 'stranger');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const content = askQuestionContentOf(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'q-3')).get()?.content,
    );
    expect(content?.status).toBe('pending');
    expect(sessions[0]?.sent).toHaveLength(0);
  });

  test('inbound photos and files are stored and listed for the coordinator', async () => {
    await connectAndPair('55');
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]).toString('base64');
    const notes = Buffer.from('ship it\n').toString('base64');
    sessions[0]?.handlers.onMessage({
      ...inbound('55', 'see these'),
      images: [{ name: 'photo.jpg', mimeType: 'image/jpeg', dataBase64: jpeg }],
      files: [{ name: 'notes.txt', mimeType: 'text/plain', dataBase64: notes }],
    });
    const rows = s.db.select().from(attachment).all();
    expect(rows).toHaveLength(2);
    const names = rows.map((row) => row.fileName).sort();
    expect(names).toEqual(['notes.txt', 'photo.jpg']);
    const stepRow = latestChiefStep();
    for (const row of rows) {
      expect(stepRow.prompt).toContain(`attachment=${row.id}`);
      expect(stepRow.prompt).toContain(row.fileName);
    }
    expect(stepRow.prompt).toContain('see these');
  });

  test('attachments that fail to download are counted, not fatal', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage({
      ...inbound('55', ''),
      images: [
        { name: 'gone.jpg', mimeType: 'image/jpeg', dataBase64: null },
        {
          name: 'bad.jpg',
          mimeType: 'image/jpeg',
          dataBase64: Buffer.from('not jpeg').toString('base64'),
        },
      ],
    });
    expect(s.db.select().from(attachment).all()).toHaveLength(0);
    const stepRow = latestChiefStep();
    expect(stepRow.prompt).toContain('2 个附件没有取到');
  });
});

describe('wechat qr login', () => {
  const doneFields = {
    token: 'BOT-TOKEN',
    ilinkBotId: 'bot@im.bot',
    ilinkUserId: 'scanner@im.wechat',
    baseUrl: 'https://ilink.example/',
  };

  const startLogin = () => {
    adapters.wechat = wechatAdapterFake;
    return service.startWechatLogin();
  };

  test('start returns the adapter QR code', async () => {
    const login = await startLogin();
    expect(login.loginId).toMatch(/^wx_test_/);
    expect(login.qr).toBe('https://ilink.example/q/ABC');
    expect(login.expiresAt).toBeGreaterThan(Date.now());
  });

  test('start and poll are a 400 without a login-capable wechat adapter', async () => {
    await expect(service.startWechatLogin()).rejects.toMatchObject({ status: 400 });
    await expect(service.pollWechatLogin(s.team.id, 'wx_test_1')).rejects.toMatchObject({
      status: 400,
    });
  });

  test('poll passes pending and expired through without creating a connection', async () => {
    const login = await startLogin();
    await expect(service.pollWechatLogin(s.team.id, login.loginId)).resolves.toEqual({
      status: 'pending',
    });
    wechatWaits.set(login.loginId, { status: 'expired' });
    await expect(service.pollWechatLogin(s.team.id, login.loginId)).resolves.toEqual({
      status: 'expired',
    });
    expect(s.db.select().from(imConnection).all()).toHaveLength(0);
  });

  test('a confirmed scan creates a connection paired to the scanning account', async () => {
    const login = await startLogin();
    wechatWaits.set(login.loginId, { status: 'done', fields: doneFields });
    const result = await service.pollWechatLogin(s.team.id, login.loginId);
    expect(result.status).toBe('done');
    if (result.status !== 'done') return;
    expect(result.connection.platform).toBe('wechat');
    expect(result.connection.accountLabel).toBe('WeChat bot@im.bot');
    expect(result.connection.pairedSenders).toEqual([
      {
        id: 'scanner@im.wechat',
        name: null,
        chatKey: 'scanner@im.wechat',
        addedAt: expect.any(Number),
      },
    ]);
    expect(wechatSessions).toHaveLength(1);

    wechatSessions[0]?.handlers.onMessage(inbound('scanner@im.wechat', 'hi', 'scanner@im.wechat'));
    expect(pairingRequests()).toHaveLength(0);
    expect(latestChiefStep().prompt).toContain('provenance=im:wechat:');
  });

  test('a wechat connection reconnects through the generic path', async () => {
    const login = await startLogin();
    wechatWaits.set(login.loginId, { status: 'done', fields: doneFields });
    const result = await service.pollWechatLogin(s.team.id, login.loginId);
    if (result.status !== 'done') throw new Error('expected a confirmed login');
    const reconnected = await service.reconnectConnection(s.team.id, result.connection.id);
    expect(reconnected.status).toBe('connecting');
    expect(wechatSessions).toHaveLength(2);
    expect(wechatSessions[0]?.stopped).toBe(true);
  });

  test('reconnect clears any prior lastSendError on the connection record', async () => {
    await service.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1',
      botToken: 'good-token',
    });
    const session = sessions[0]!;
    session.failWith = new ImSendError('permanent', 'chat gone');
    session.handlers.onMessage(inbound('99', 'ping'));
    await vi.waitFor(() =>
      expect(service.listConnections(s.team.id)[0]?.lastSendError).toBe('chat gone'),
    );
    const reconnected = await service.reconnectConnection(s.team.id, connRow()!.id);
    expect(reconnected.lastSendError).toBeNull();
  });
});

describe('text reply cards, cursor recovery, and stale session guards', () => {
  const sendQuestionAndPark = async (requestId: string) => {
    sessions[0]?.handlers.onMessage(inbound('55', 'pick something'));
    const stepRow = latestChiefStep();
    claimTurn(stepRow.id);
    createOrGetQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        threadId: stepRow.buildId,
        requestId,
        questions: [
          {
            header: '选择',
            question: 'Pick one?',
            options: [{ label: 'Alpha' }, { label: 'Beta' }],
          },
        ],
        askedFor: [],
      },
    );
    await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));
    const card = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get();
    const parked = { ...(JSON.parse(card?.content as string) as object), parkedAt: nowMs() };
    s.db
      .update(chiefMessage)
      .set({ content: JSON.stringify(parked) })
      .where(eq(chiefMessage.id, requestId))
      .run();
    settleTurn(stepRow.id);
    return stepRow;
  };

  test('text reply resolves pending question card and resumes reply to IM', async () => {
    seedRoute(s, 'coordinator');
    await connectAndPair('55');
    const stepRow = await sendQuestionAndPark('q-text-1');
    const stepsBefore = allChiefTurns().length;
    sessions[0]?.sent.splice(0);

    sessions[0]?.handlers.onMessage(inbound('55', '2.'));

    const answered = askQuestionContentOf(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'q-text-1')).get()?.content,
    );
    expect(answered?.status).toBe('answered');
    expect(answered?.answers).toEqual([{ header: '选择', choices: ['Beta'] }]);
    const pending = s.db
      .select()
      .from(coordinatorInput)
      .where(
        and(eq(coordinatorInput.threadId, stepRow.buildId), eq(coordinatorInput.state, 'pending')),
      )
      .all()
      .map(toTurn);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.ownerSaid).toBeNull();
    expect(allChiefTurns()).toHaveLength(stepsBefore + 1);
    expect(
      s.db
        .select()
        .from(imTurnOrigin)
        .where(eq(imTurnOrigin.stepId, pending[0]?.id ?? ''))
        .get()?.chatKey,
    ).toBe('777');
    claimTurn(pending[0]?.id ?? '');
    upsertChiefRow(
      { db: s.db, convHub: s.convHub },
      {
        id: 'asst-beta',
        threadId: stepRow.buildId,
        role: 'assistant',
        content: 'picked Beta',
        createdAt: nowMs() + 1,
      },
    );
    settleTurn(pending[0]?.id ?? '');
    service.runtime.turnFinished(stepById(pending[0]?.id ?? ''));
    await vi.waitFor(() =>
      expect(sessions[0]?.sent.some((msg) => msg.text === 'picked Beta')).toBe(true),
    );
  });

  test('text reply resolves approval card after restart without creating a user turn', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'send it'));
    const stepRow = latestChiefStep();
    claimTurn(stepRow.id);
    const { proposalId } = proposeAction(s.db, {
      teamId: s.team.id,
      actionId: 'connector.gmail.send_message',
      targetId: 'mailto:ian@example.com',
      input: { to: 'mailto:ian@example.com', body: 'hi' },
      threadId: stepRow.buildId,
      scopeProjectId: null,
      card: [
        {
          header: '发送',
          question: 'Send this mail?',
          options: [{ label: '发送' }, { label: '不发' }],
        },
      ],
    });
    announceQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      stepRow.buildId,
      `approval-${proposalId}`,
    );
    await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));
    settleTurn(stepRow.id);

    await service.shutdown();
    await service.resume();
    sessions[1]?.handlers.onMessage(inbound('55', '１'));

    expect(
      s.db.select().from(actionProposal).where(eq(actionProposal.id, proposalId)).get()?.status,
    ).toBe('executed');
    await vi.waitFor(() =>
      expect(sessions[1]?.sent.some((msg) => msg.text === endingText('zh', 'executed'))).toBe(true),
    );

    const { proposalId: secondProposal } = proposeAction(s.db, {
      teamId: s.team.id,
      actionId: 'connector.gmail.send_message',
      targetId: 'mailto:ian@example.com',
      input: { to: 'mailto:ian@example.com', body: 'hi 2' },
      threadId: stepRow.buildId,
      scopeProjectId: null,
      card: [
        {
          header: '发送',
          question: 'Send second mail?',
          options: [{ label: '发送' }, { label: '不发' }],
        },
      ],
    });
    const wakeStep = stepById(`wake:${proposalId}:${stepRow.buildId}`);
    claimTurn(wakeStep.id);
    announceQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      stepRow.buildId,
      `approval-${secondProposal}`,
    );
    await vi.waitFor(() =>
      expect(sessions[1]?.sent.some((msg) => msg.text.includes('Send second mail?'))).toBe(true),
    );
    settleTurn(wakeStep.id);

    sessions[1]?.handlers.onMessage(inbound('55', '发送'));
    expect(
      s.db.select().from(actionProposal).where(eq(actionProposal.id, secondProposal)).get()?.status,
    ).toBe('executed');
  });

  test('non-matching text, zero, out-of-range digits, attachments, and unpaired replies do not answer pending cards', async () => {
    await connectAndPair('55');
    await sendQuestionAndPark('q-guard');
    const note = Buffer.from('note\n').toString('base64');

    sessions[0]?.handlers.onMessage(inbound('55', '0'));
    sessions[0]?.handlers.onMessage(inbound('55', '9'));
    sessions[0]?.handlers.onMessage(inbound('55', 'maybe'));
    sessions[0]?.handlers.onMessage({
      ...inbound('55', '1'),
      files: [{ name: 'note.txt', mimeType: 'text/plain', dataBase64: note }],
    });
    sessions[0]?.handlers.onMessage(inbound('stranger', '1', 'chat-stranger'));

    const content = askQuestionContentOf(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'q-guard')).get()?.content,
    );
    expect(content?.status).toBe('pending');
  });

  test('restores slack pollOffset and wechat encrypted contextTokens across shutdown and resume', async () => {
    adapters.wechat = wechatAdapterFake;
    await service.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1',
      botToken: 'good-token',
    });
    sessions[0]?.handlers.onOffset?.(102);
    expect(connRow()?.pollOffset).toBe('102');

    const login = await service.startWechatLogin();
    wechatWaits.set(login.loginId, {
      status: 'done',
      fields: {
        token: 'wx-tok',
        ilinkBotId: 'wx@im.bot',
        ilinkUserId: 'u1@im.wechat',
        baseUrl: 'https://ilink.example/',
      },
    });
    await service.pollWechatLogin(s.team.id, login.loginId);
    const wxHandlers = wechatSessions[0]?.handlers as {
      onOffset?: (offset: string | number) => void;
      onSecretField?: (key: string, value: string) => void;
    };
    wxHandlers.onOffset?.('BUF-2');
    wxHandlers.onSecretField?.('contextTokensJson', JSON.stringify({ 'u1@im.wechat': 'CTX-9' }));

    await service.shutdown();
    await service.resume();

    expect(sessions[1]?.fields.pollOffset).toBe('102');
    expect(wechatSessions[1]?.fields.pollOffset).toBe('BUF-2');
    expect(wechatSessions[1]?.fields.contextTokensJson).toBe(
      JSON.stringify({ 'u1@im.wechat': 'CTX-9' }),
    );
  });

  test('handles corrupt secretCipher, deleted rows, and stale session errors safely', async () => {
    await service.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1',
      botToken: 'good-token',
    });
    const first = sessions[0]!;
    const id = connRow()!.id;
    let rejectFirst: ((err: Error) => void) | undefined;
    first.onSend = () =>
      new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      });
    first.handlers.onMessage(inbound('99', 'ping'));
    await vi.waitFor(() => expect(rejectFirst).toBeTypeOf('function'));

    await service.reconnectConnection(s.team.id, id);
    rejectFirst?.(new ImSendError('permanent', 'old session broke'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(service.listConnections(s.team.id)[0]?.lastSendError).toBeNull();

    const firstHandlers = first.handlers as {
      onOffset?: (offset: string | number) => void;
      onSecretField?: (key: string, value: string) => void;
    };
    s.db
      .update(imConnection)
      .set({ secretCipher: 'not-valid-cipher' })
      .where(eq(imConnection.id, id))
      .run();
    expect(() => firstHandlers.onSecretField?.('contextTokensJson', '{}')).not.toThrow();

    await service.reconnectConnection(s.team.id, id);
    expect(connRow()?.status).toBe('error');

    await service.deleteConnection(s.team.id, id);
    expect(() => firstHandlers.onOffset?.(999)).not.toThrow();
    expect(() => firstHandlers.onSecretField?.('contextTokensJson', '{}')).not.toThrow();
  });

  test('next successful send clears lastSendError and ready reconnect preserves pairedSenders', async () => {
    await connectAndPair('55');
    const id = connRow()!.id;
    const session = sessions[0]!;
    session.handlers.onStatus('ready');
    session.failWith = new ImSendError('permanent', 'upstream failed');
    session.handlers.onMessage(inbound('55', 'first ask'));
    const failedStep = latestChiefStep();
    claimTurn(failedStep.id);
    upsertChiefRow(
      { db: s.db, convHub: s.convHub },
      {
        id: 'asst-fail-1',
        threadId: failedStep.buildId,
        role: 'assistant',
        content: 'blocked reply',
        createdAt: nowMs() + 1,
      },
    );
    settleTurn(failedStep.id);
    service.runtime.turnFinished(stepById(failedStep.id));
    await vi.waitFor(() =>
      expect(service.listConnections(s.team.id)[0]?.lastSendError).toBe('upstream failed'),
    );

    session.failWith = null;
    session.handlers.onMessage(inbound('55', 'second ask'));
    const okStep = latestChiefStep();
    claimTurn(okStep.id);
    upsertChiefRow(
      { db: s.db, convHub: s.convHub },
      {
        id: 'asst-ok-2',
        threadId: okStep.buildId,
        role: 'assistant',
        content: 'recovered reply',
        createdAt: nowMs() + 1,
      },
    );
    settleTurn(okStep.id);
    service.runtime.turnFinished(stepById(okStep.id));
    await vi.waitFor(() => {
      expect(session.sent.some((msg) => msg.text === 'recovered reply')).toBe(true);
      expect(service.listConnections(s.team.id)[0]?.lastSendError).toBeNull();
    });
    expect(connRow()?.status).toBe('ready');

    const reconnected = await service.reconnectConnection(s.team.id, id);
    expect(reconnected.pairedSenders.map((sender) => sender.id)).toEqual(['55']);
  });
});

describe('Wave 4B UX fixes', () => {
  test('suppresses lastAssistantText in turnFinished after notify_user or ask_user while preserving direct replies', async () => {
    await connectAndPair('55');
    const session = sessions[0]!;

    session.handlers.onMessage(inbound('55', 'send notice only'));
    const notifyStep = latestChiefStep();
    claimTurn(notifyStep.id);
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId: notifyStep.buildId,
        message: 'actual reply for user',
        agent: { name: 'Coordinator', avatarUrl: null },
      },
    );
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-wake-summary-1',
        threadId: notifyStep.buildId,
        role: 'assistant',
        content: '已通过 notify_user (provenance: im:slack:c1:777) 回复。本轮结束。',
        createdAt: nowMs() + 5,
      },
    );
    settleTurn(notifyStep.id);
    service.runtime.turnFinished(stepById(notifyStep.id));
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.sent).toHaveLength(1);
    expect(session.sent[0]?.text).toBe('actual reply for user');

    session.sent.splice(0);
    session.handlers.onMessage(inbound('55', 'ask me options'));
    const askStep = latestChiefStep();
    claimTurn(askStep.id);
    createOrGetQuestion(
      { db: s.db, convHub: s.convHub, hub: s.hub, user: s.user },
      {
        threadId: askStep.buildId,
        requestId: 'ask-suppressed-1',
        questions: [
          {
            header: 'Pick',
            question: '选择哪一项',
            options: [{ label: '选项 A' }, { label: '选项 B' }],
          },
        ],
        askedFor: [],
      },
    );
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-wake-summary-2',
        threadId: askStep.buildId,
        role: 'assistant',
        content: '已发送确认卡，正在等待用户回答，本轮结束。',
        createdAt: nowMs() + 15,
      },
    );
    settleTurn(askStep.id);
    service.runtime.turnFinished(stepById(askStep.id));
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.sent).toHaveLength(1);
    expect(session.sent[0]?.buttons?.[0]?.map((b) => b.label)).toEqual(['选项 A', '选项 B']);

    session.sent.splice(0);
    session.handlers.onMessage(inbound('55', 'direct ping'));
    const directStep = latestChiefStep();
    claimTurn(directStep.id);
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-direct-3',
        threadId: directStep.buildId,
        role: 'assistant',
        content: 'direct pong',
        createdAt: nowMs() + 25,
      },
    );
    settleTurn(directStep.id);
    service.runtime.turnFinished(stepById(directStep.id));
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    expect(session.sent[0]?.text).toBe('direct pong');
  });

  test('settleCard clears platform buttons on fresh and stale card clicks', async () => {
    await connectAndPair('55');
    const session = sessions[0]!;
    session.handlers.onMessage(inbound('55', 'send card'));
    const turn = latestChiefStep();
    claimTurn(turn.id);
    createOrGetQuestion(
      { db: s.db, convHub: s.convHub, hub: s.hub, user: s.user },
      {
        threadId: turn.buildId,
        requestId: 'ask-settle-1',
        questions: [
          {
            header: 'Confirm',
            question: '继续吗',
            options: [{ label: '同意' }, { label: '取消' }],
          },
        ],
        askedFor: [],
      },
    );
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    settleTurn(turn.id);
    service.runtime.turnFinished(stepById(turn.id));

    const ref: ImCardMessageRef = { chatKey: '777', messageRef: 'm-1', text: '继续吗' };
    session.handlers.onAction?.({
      chat: { key: '777', kind: 'direct', title: null },
      sender: { id: '55', name: 'Ian' },
      value: 'imcb:ask-settle-1:1',
      messageId: 'act-1',
      cardMessage: ref,
    });
    session.handlers.onAction?.({
      chat: { key: '777', kind: 'direct', title: null },
      sender: { id: '55', name: 'Ian' },
      value: 'imcb:ask-settle-1:0',
      messageId: 'act-2',
      cardMessage: ref,
    });
    await vi.waitFor(() => expect(session.settledCards).toHaveLength(2));
    expect(session.settledCards).toEqual([
      { ref, summary: '已选择：取消' },
      { ref, summary: '已处理' },
    ]);
  });

  test('a notice restated as the closing reply reaches the chat once; work after the notice still sends the answer', async () => {
    await connectAndPair('55');
    const session = sessions[0]!;
    const toolRow = (id: string, threadId: string, name: string, at: number) =>
      upsertChiefRow(
        { db: s.db },
        {
          id,
          threadId,
          role: 'assistant',
          content: { kind: 'toolcall', call: { id, name, arguments: {} } },
          createdAt: at,
        },
      );
    const runTurn = async (
      text: string,
      noticeText: string,
      after: (threadId: string, startedAt: number) => void,
    ): Promise<string[]> => {
      session.sent.splice(0);
      session.handlers.onMessage(inbound('55', text));
      const turn = latestChiefStep();
      claimTurn(turn.id);
      const startedAt = nowMs();
      notifyChiefMessage(
        { db: s.db, hub: s.hub, user: s.user },
        {
          threadId: turn.buildId,
          message: noticeText,
          agent: { name: 'Coordinator', avatarUrl: null },
        },
      );
      await vi.waitFor(() => expect(session.sent).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      after(turn.buildId, startedAt);
      settleTurn(turn.id);
      service.runtime.turnFinished(stepById(turn.id));
      await new Promise((resolve) => setTimeout(resolve, 100));
      return session.sent.map((m) => m.text);
    };
    const reply = (threadId: string, id: string, content: string, offset: number) =>
      upsertChiefRow(
        { db: s.db },
        { id, threadId, role: 'assistant', content, createdAt: nowMs() + offset },
      );

    const restated = await runTurn(
      'A? B?',
      'A is the first letter; B is the second.',
      (threadId) => {
        toolRow('notify-a', threadId, 'suggest_replies', nowMs());
        reply(threadId, 'close-a', 'A is letter one, B is letter two.', 5);
      },
    );
    expect(restated).toEqual(['A is the first letter; B is the second.']);

    const worked = await runTurn('look it up', 'Looking it up.', (threadId) => {
      toolRow('bash-b', threadId, 'bash', nowMs());
      reply(threadId, 'answer-b', 'The latest version is 2.1.', 5);
    });
    expect(worked).toEqual(['Looking it up.', 'The latest version is 2.1.']);

    const sameMessage = await runTurn('look it up again', 'Checking now.', (threadId) => {
      toolRow('search-c', threadId, 'web_search', nowMs());
      reply(threadId, 'answer-c', 'The latest version is 2.2.', 5);
    });
    expect(sameMessage).toEqual(['Checking now.', 'The latest version is 2.2.']);
  });

  test('the answer written after the owner picks on a card still reaches the chat', async () => {
    await connectAndPair('55');
    const session = sessions[0]!;
    session.handlers.onMessage(inbound('55', 'which one?'));
    const turn = latestChiefStep();
    claimTurn(turn.id);
    createOrGetQuestion(
      { db: s.db, convHub: s.convHub, hub: s.hub, user: s.user },
      {
        threadId: turn.buildId,
        requestId: 'ask-answered-1',
        questions: [
          { header: 'Pick', question: 'A or B?', options: [{ label: 'A' }, { label: 'B' }] },
        ],
        askedFor: [],
      },
    );
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    answerQuestion(
      { db: s.db },
      {
        threadId: turn.buildId,
        requestId: 'ask-answered-1',
        answers: [{ header: 'Pick', choices: ['B'] }],
      },
    );
    upsertChiefRow(
      { db: s.db },
      {
        id: 'answer-after-card',
        threadId: turn.buildId,
        role: 'assistant',
        content: 'B it is: done.',
        createdAt: nowMs() + 5,
      },
    );
    settleTurn(turn.id);
    service.runtime.turnFinished(stepById(turn.id));
    await vi.waitFor(() => expect(session.sent).toHaveLength(2));
    expect(session.sent[1]?.text).toBe('B it is: done.');
  });

  test('a message sent while the same chat is busy queues its own turn and steers nothing', async () => {
    await connectAndPair('55');
    const conn = connRow()!;
    const secondSender = { id: '66', name: 'Other', chatKey: '888', addedAt: nowMs() };
    s.db
      .update(imConnection)
      .set({ pairedSenders: [...conn.pairedSenders, secondSender] })
      .where(eq(imConnection.id, conn.id))
      .run();

    const session = sessions[0]!;
    session.handlers.onMessage(inbound('55', 'summarise today', '777'));
    const first = latestChiefStep();
    claimTurn(first.id);
    session.handlers.onMessage(inbound('55', '1+1?', '777'));
    expect(
      s.db
        .select()
        .from(coordinatorInput)
        .where(eq(coordinatorInput.threadId, first.buildId))
        .all(),
    ).toHaveLength(2);
    const queued = latestChiefStep();
    expect(queued.id).not.toBe(first.id);
    expect(queued.status).toBe('pending');
    expect(queued.holdReason).toBeNull();
    expect(queued.prompt).toContain('1+1?');
    expect(stepById(first.id).prompt).not.toContain('1+1?');
    expect(
      s.db.select().from(imTurnOrigin).where(eq(imTurnOrigin.stepId, queued.id)).get(),
    ).toMatchObject({ connId: conn.id, chatKey: '777' });

    session.handlers.onMessage(inbound('66', 'different chat turn', '888'));
    const otherStep = latestChiefStep();
    expect(otherStep.prompt).toContain('different chat turn');
    expect(otherStep.prompt).not.toContain('1+1?');
  });
});

describe('honest IM turn failures', () => {
  const failureText = (reason: string) => `本轮处理失败：${reason}。请再发一次。`;

  const recordTurnError = (stepId: string, threadId: string, message: string) => {
    upsertChiefRow(
      { db: s.db },
      {
        id: `chief-err-${stepId}`,
        threadId,
        role: 'system',
        content: JSON.stringify({ kind: 'chief_turn_error', message }),
        createdAt: nowMs() + 1,
      },
    );
  };

  const failTurn = (stepId: string, error?: string) => {
    const stepRow = stepById(stepId);
    claimTurn(stepRow.id);
    if (error !== undefined) recordTurnError(stepRow.id, stepRow.buildId, error);
    markTurnFailed(stepRow.id);
    service.runtime.turnFinished(stepById(stepRow.id));
  };

  const pendingChiefStep = () => {
    const row = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.state, 'pending'))
      .all()
      .map(toTurn)
      .at(-1);
    if (row === undefined) throw new Error('expected a pending chief turn');
    return row;
  };

  const sentTexts = () => sessions[0]?.sent.map((msg) => msg.text) ?? [];

  test('names the ACP startup timeout instead of the generic failure', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'summarize this'));
    const stepRow = latestChiefStep();
    failTurn(stepRow.id, 'ACP initialization timed out');

    await vi.waitFor(() => expect(sentTexts()).toContain(failureText('模型运行环境启动超时')));
    expect(sentTexts()).not.toContain('本轮处理失败，请稍后重试。');
  });

  test('names MCP readiness and ACP disconnects', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'first ask'));
    failTurn(
      latestChiefStep().id,
      'ACP initialize failed (protocolVersion client=1, agent=1): Internal error: MCP servers did not become ready in time.',
    );
    await vi.waitFor(() =>
      expect(sentTexts()).toContain(failureText('模型运行环境需要的工具服务未能按时启动')),
    );

    sessions[0]?.handlers.onMessage(inbound('55', 'second ask'));
    failTurn(
      pendingChiefStep().id,
      'devin ACP exited (3): auth_unavailable: 运行时与共享服务断开连接',
    );
    await vi.waitFor(() => expect(sentTexts()).toContain(failureText('模型服务连接断开了')));
  });

  test('falls back to the first error line, never a stack', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'try again'));
    failTurn(latestChiefStep().id, 'upstream exploded\n    at foo.js:1:2');

    await vi.waitFor(() => expect(sentTexts()).toContain(failureText('upstream exploded')));
    expect(sentTexts().every((text) => !text.includes('at foo.js'))).toBe(true);
  });

  test('says no reason was recorded when the turn has no error row', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'no reason turn'));
    failTurn(latestChiefStep().id);

    await vi.waitFor(() => expect(sentTexts()).toContain(failureText('服务没有记录原因')));
  });

  test('keeps an image-only attachment and names a failed image turn', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage({
      ...inbound('55', ''),
      images: [
        {
          name: 'wechat-image-1.jpg',
          mimeType: 'image/jpeg',
          dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]).toString('base64'),
        },
      ],
    });

    const rows = s.db.select().from(attachment).all();
    expect(rows).toHaveLength(1);
    const stepRow = latestChiefStep();
    expect(stepRow.prompt).toContain(`attachment=${rows[0]?.id}`);
    expect(stepRow.prompt).not.toContain('没有取到');

    failTurn(stepRow.id, 'ACP initialization timed out');
    await vi.waitFor(() => expect(sentTexts()).toContain(failureText('模型运行环境启动超时')));
  });

  test('names an unreachable skills service', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'skills turn'));
    failTurn(latestChiefStep().id, 'team skills distribution failed: fetch failed');

    await vi.waitFor(() => expect(sentTexts()).toContain(failureText('技能服务连不上')));
  });

  test('removes URLs and absolute paths from an unknown error', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'unknown failure'));
    failTurn(
      latestChiefStep().id,
      'boom https://provider.example/x at /Users/alice/secret/file.ts:12\nsecond line',
    );

    await vi.waitFor(() => expect(sentTexts()).toContain(failureText('boom at')));
    expect(sentTexts().every((text) => !text.includes('http'))).toBe(true);
    expect(sentTexts().every((text) => !text.includes('/Users/alice'))).toBe(true);
    expect(sentTexts().every((text) => !text.includes('second line'))).toBe(true);
  });

  test('removes addresses, credentials and emails from an unknown error', async () => {
    await connectAndPair('55');
    const cases: [string, string][] = [
      ['connect ECONNREFUSED 10.0.0.5:5432', 'connect ECONNREFUSED'],
      [
        `Incorrect API key provided: ${['sk', 'abcd1234efgh'].join('-')}`,
        'Incorrect API key provided',
      ],
      ['mail owner@example.com', 'mail'],
      ['dial api.internal:5432', 'dial'],
    ];
    for (const [reason, expected] of cases) {
      sessions[0]?.handlers.onMessage(inbound('55', 'unknown failure'));
      failTurn(pendingChiefStep().id, reason);
      await vi.waitFor(() => expect(sentTexts()).toContain(failureText(expected)));
    }
  });

  test('caps an unknown error at one sentence', async () => {
    await connectAndPair('55');
    sessions[0]?.handlers.onMessage(inbound('55', 'long failure'));
    const long = 'the quick brown fox '.repeat(20);
    failTurn(latestChiefStep().id, long);

    await vi.waitFor(() =>
      expect(sentTexts()).toContain(failureText(long.trim().slice(0, 120).trim())),
    );
  });
});

describe('one message per chat turn', () => {
  test('a turn claimed the millisecond the previous answer finished does not resend that answer', async () => {
    await connectAndPair('55');
    const session = sessions[0]!;

    session.handlers.onMessage(inbound('55', 'first question'));
    const first = latestChiefStep();
    const firstClaimedAt = nowMs();
    const finishedAt = firstClaimedAt + 5;
    claimTurn(first.id);
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-first-answer',
        threadId: first.buildId,
        role: 'assistant',
        content: 'first answer',
        createdAt: finishedAt,
      },
    );
    upsertChiefRow(
      { db: s.db },
      {
        id: 'asst-first-chart',
        threadId: first.buildId,
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: 'call-first-chart',
            name: 'show_chart',
            input: {},
            result: JSON.stringify({
              block: 'chart',
              chart: {
                type: 'bar',
                title: 'First',
                categories: ['a'],
                series: [{ name: 's', values: [1] }],
              },
              fallbackMarkdown: 'first chart',
            }),
          },
        },
        createdAt: finishedAt,
      },
    );
    settleTurn(first.id);
    service.runtime.turnFinished(stepById(first.id));
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    session.sent.splice(0);

    session.handlers.onMessage(inbound('55', 'second question'));
    const second = latestChiefStep();
    claimTurn(second.id);
    settleTurn(second.id);
    service.runtime.turnFinished(stepById(second.id));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.sent.map((sent) => sent.text)).not.toContainEqual(
      expect.stringContaining('first answer'),
    );
    expect(session.sent.map((sent) => sent.text)).not.toContainEqual(
      expect.stringContaining('first chart'),
    );
  });

  test('the closing narration after a message already sent in the same turn is dropped', async () => {
    await connectAndPair('55');
    const session = sessions[0]!;
    session.handlers.onMessage(inbound('55', 'handle this attachment'));
    const turn = latestChiefStep();
    claimTurn(turn.id);
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId: turn.buildId,
        message: '收到，我看一下这个附件。',
        agent: { name: 'Coordinator', avatarUrl: null },
      },
    );
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId: turn.buildId,
        message: '已通过 notify_user 回复，本轮结束。',
        final: true,
        agent: { name: 'Coordinator', avatarUrl: null },
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.sent).toHaveLength(1);
    expect(session.sent[0]?.text).toBe('收到，我看一下这个附件。');
  });

  test('two explicit messages from one turn both reach the chat', async () => {
    await connectAndPair('55');
    const session = sessions[0]!;
    session.handlers.onMessage(inbound('55', 'handle this attachment'));
    const turn = latestChiefStep();
    claimTurn(turn.id);
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId: turn.buildId,
        message: '收到，我看一下这个附件。',
        agent: { name: 'Coordinator', avatarUrl: null },
      },
    );
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId: turn.buildId,
        message: '附件第 3 页的数字不对：应为 42。',
        agent: { name: 'Coordinator', avatarUrl: null },
      },
    );
    await vi.waitFor(() => expect(session.sent).toHaveLength(2));
    expect(session.sent[1]?.text).toBe('附件第 3 页的数字不对：应为 42。');
  });

  test('a question card already in the chat is not repeated by the thread notification that follows it', async () => {
    await connectAndPair('55');
    const session = sessions[0]!;
    session.handlers.onMessage(inbound('55', 'ask me something'));
    const turn = latestChiefStep();
    claimTurn(turn.id);
    createOrGetQuestion(
      { db: s.db, convHub: s.convHub, hub: s.hub, user: s.user },
      {
        threadId: turn.buildId,
        requestId: 'ask-dup-1',
        questions: [
          {
            header: 'Pick',
            question: '选哪一项',
            options: [{ label: '选项 A' }, { label: '选项 B' }],
          },
        ],
        askedFor: [],
      },
    );
    await vi.waitFor(() => expect(session.sent).toHaveLength(1));
    expect(session.sent[0]?.buttons?.[0]?.map((b) => b.label)).toEqual(['选项 A', '选项 B']);
    settleTurn(turn.id);
    announceQuestion(
      { db: s.db, convHub: s.convHub, hub: s.hub, user: s.user },
      turn.buildId,
      'ask-dup-1',
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.sent).toHaveLength(1);
  });
});

describe('away notice delivery across channels', () => {
  const seedNotice = (entityId: string, deliveryId: string) => {
    const id = `${s.user.id}:${entityId}`;
    s.db
      .insert(notification)
      .values({
        id,
        teamId: s.team.id,
        userId: s.user.id,
        type: 'build_review',
        entityId,
        entityRef: { title: '示例任务', projectId: null, seqNum: null },
        agentName: 'Coordinator',
        agentAvatarUrl: null,
        snippet: '请审核',
        readAt: null,
        createdAt: nowMs(),
        channels: ['in_app'],
        deliveryId,
        deliveryStatus: 'away',
        deliveryTarget: null,
        deliveryDueAt: null,
      })
      .run();
    return id;
  };

  const readyConnections = async () => {
    adapters.wechat = wechatAdapterFake;
    const slack = await service.createConnection(
      s.team.id,
      'slack',
      { appToken: 'xapp-1', botToken: 'tok-1' },
      {
        pairedSenders: [{ id: 'sl-user', name: null, chatKey: 'sl-chat', addedAt: nowMs() }],
      },
    );
    const wechat = await service.createConnection(
      s.team.id,
      'wechat',
      { token: 'wx-token', ilinkBotId: 'bot' },
      {
        pairedSenders: [{ id: 'wx-user', name: null, chatKey: 'wx-chat', addedAt: nowMs() }],
      },
    );
    s.db
      .update(imConnection)
      .set({ status: 'ready', updatedAt: 2_000 })
      .where(eq(imConnection.id, slack.id))
      .run();
    s.db
      .update(imConnection)
      .set({ status: 'ready', updatedAt: 3_000 })
      .where(eq(imConnection.id, wechat.id))
      .run();
    return { slack, wechat };
  };

  test('a WeChat needs-inbound refusal skips that channel until the sender messages again', async () => {
    const { slack, wechat } = await readyConnections();
    const wechatSession = wechatSessions[0];
    if (wechatSession === undefined) throw new Error('expected a wechat session');
    wechatSession.failWith = new ImSendError(
      'permanent',
      'WeChat could not prepare the reply (prepare failed)',
      { reason: 'wechat-needs-inbound' },
    );
    const notificationId = seedNotice('todo-away-1', 'deliv-away-1');

    const result = service.runtime.sendAwayNotice?.({
      teamId: s.team.id,
      entityId: 'todo-away-1',
      type: 'build_review',
      notificationId,
      title: '任务「示例任务」等你审核',
      body: '请审核',
      href: '/app/todo/todo-away-1',
      deliveryId: 'deliv-away-1',
    });

    expect(result?.sent).toBe(true);
    await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));
    expect(wechatSession.sent).toHaveLength(0);
    expect(sessions[0]?.sent[0]?.chatKey).toBe('sl-chat');
    expect(sessions[0]?.sent[0]?.text).toContain('等你审核');
    const connections = service.listConnections(s.team.id);
    expect(connections.find((c) => c.id === wechat.id)?.lastSendErrorReason).toBe(
      'wechat-needs-inbound',
    );
    expect(
      s.db
        .select({ deliveryTarget: notification.deliveryTarget })
        .from(notification)
        .where(eq(notification.id, notificationId))
        .get()?.deliveryTarget,
    ).toBe(`im:${slack.id}`);

    // The upstream would accept a reply now, but no inbound has reached this sender,
    // so the next notice must not retry WeChat.
    wechatSession.failWith = null;
    const secondId = seedNotice('todo-away-2', 'deliv-away-2');
    service.runtime.sendAwayNotice?.({
      teamId: s.team.id,
      entityId: 'todo-away-2',
      type: 'build_review',
      notificationId: secondId,
      title: '任务「第二个任务」等你审核',
      body: '请审核第二件事',
      href: '/app/todo/todo-away-2',
      deliveryId: 'deliv-away-2',
    });
    await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(2));
    expect(wechatSession.sendCount).toBe(1);
    expect(wechatSession.sent).toHaveLength(0);
    expect(sessions[0]?.sent[1]?.chatKey).toBe('sl-chat');
    expect(
      service.listConnections(s.team.id).find((c) => c.id === wechat.id)?.lastSendErrorReason,
    ).toBe('wechat-needs-inbound');

    // The sender messages the bot again, which gives WeChat the inbound context it needs.
    wechatSession.handlers.onMessage(inbound('wx-user', 'hi', 'wx-chat'));
    expect(
      service.listConnections(s.team.id).find((c) => c.id === wechat.id)?.lastSendErrorReason,
    ).toBeNull();

    const thirdId = seedNotice('todo-away-3', 'deliv-away-3');
    service.runtime.sendAwayNotice?.({
      teamId: s.team.id,
      entityId: 'todo-away-3',
      type: 'build_review',
      notificationId: thirdId,
      title: '任务「第三个任务」等你审核',
      body: '请审核第三件事',
      href: '/app/todo/todo-away-3',
      deliveryId: 'deliv-away-3',
    });
    await vi.waitFor(() => expect(wechatSession.sent).toHaveLength(1));
    expect(wechatSession.sent[0]?.chatKey).toBe('wx-chat');
  });

  test('reading the notice while the first channel refuses stops the second channel', async () => {
    const { wechat } = await readyConnections();
    const wechatSession = wechatSessions[0];
    if (wechatSession === undefined) throw new Error('expected a wechat session');
    const notificationId = seedNotice('todo-away-read', 'deliv-away-read');
    wechatSession.onSend = async () => {
      s.db
        .update(notification)
        .set({ readAt: nowMs() })
        .where(eq(notification.id, notificationId))
        .run();
      throw new ImSendError('permanent', 'WeChat refused the reply (prepare failed)', {
        reason: 'wechat-needs-inbound',
      });
    };

    service.runtime.sendAwayNotice?.({
      teamId: s.team.id,
      entityId: 'todo-away-read',
      type: 'build_review',
      notificationId,
      title: '任务「已读」等你审核',
      body: '请审核已读',
      href: '/app/todo/todo-away-read',
      deliveryId: 'deliv-away-read',
    });

    await vi.waitFor(() => expect(wechatSession.sent).toHaveLength(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sessions[0]?.sent).toHaveLength(0);
    expect(wechat.id).not.toBe('');
  });

  test('a refused turn reply stays on its origin channel', async () => {
    const { wechat } = await readyConnections();
    const wechatSession = wechatSessions[0];
    if (wechatSession === undefined) throw new Error('expected a wechat session');
    wechatSession.failWith = new ImSendError(
      'permanent',
      'WeChat refused the reply (prepare failed)',
      { reason: 'wechat-needs-inbound' },
    );
    const { row } = recordEffect(s.db, {
      teamId: s.team.id,
      scopeKind: 'imConnection',
      scopeId: wechat.id,
      kind: 'im-send',
      dedupeKey: effectDedupeKey('im-send', 'turn-reply-1'),
      payload: {
        connId: wechat.id,
        chatKey: 'wx-chat',
        text: '本轮结果',
        replyToMessageId: null,
        buttons: null,
        requestId: null,
        owned: null,
        deliveryId: null,
        notice: null,
      },
    });
    await runEffectRow(s.db, effectRegistry, row.id);

    expect(wechatSession.sent).toHaveLength(0);
    expect(sessions[0]?.sent).toHaveLength(0);
  });

  test('when every channel refuses, the effect fails and the reason stays on the record', async () => {
    const { wechat } = await readyConnections();
    const wechatSession = wechatSessions[0];
    const slackSession = sessions[0];
    if (wechatSession === undefined || slackSession === undefined) {
      throw new Error('expected sessions');
    }
    wechatSession.failWith = new ImSendError(
      'permanent',
      'WeChat refused the reply (prepare failed)',
      { reason: 'wechat-needs-inbound' },
    );
    slackSession.failWith = new ImSendError('permanent', 'Slack answered 403');

    service.runtime.sendAwayNotice?.({
      teamId: s.team.id,
      entityId: 'todo-away-3',
      type: 'build_review',
      notificationId: seedNotice('todo-away-3', 'deliv-away-3'),
      title: '任务「第三个任务」等你审核',
      body: '请审核第三件事',
      href: '/app/todo/todo-away-3',
      deliveryId: 'deliv-away-3',
    });

    await vi.waitFor(() => {
      const failed = s.db
        .select({ id: externalEffect.id })
        .from(externalEffect)
        .where(and(eq(externalEffect.kind, 'im-send'), eq(externalEffect.state, 'failed')))
        .get();
      expect(failed).toBeDefined();
    });
    expect(wechatSession.sent).toHaveLength(0);
    expect(slackSession.sent).toHaveLength(0);
    const connections = service.listConnections(s.team.id);
    expect(connections.find((c) => c.id === wechat.id)?.lastSendErrorReason).toBe(
      'wechat-needs-inbound',
    );
  });

  test('a permanent refusal is stored once and survives a restart until reconnect', async () => {
    const { wechat } = await readyConnections();
    const wechatSession = wechatSessions[0];
    if (wechatSession === undefined) throw new Error('expected a wechat session');
    wechatSession.failWith = new ImSendError(
      'permanent',
      'WeChat could not prepare the reply (prepare failed)',
      { reason: 'wechat-needs-inbound' },
    );
    const { row } = recordEffect(s.db, {
      teamId: s.team.id,
      scopeKind: 'imConnection',
      scopeId: wechat.id,
      kind: 'im-send',
      dedupeKey: effectDedupeKey('im-send', 'durable-failure-1'),
      payload: {
        connId: wechat.id,
        chatKey: 'wx-chat',
        text: '本轮结果',
        replyToMessageId: null,
        buttons: null,
        requestId: null,
        owned: null,
        deliveryId: null,
        notice: null,
      },
    });
    await runEffectRow(s.db, effectRegistry, row.id);

    expect(wechatSession.sendCount).toBe(1);
    const stored = s.db
      .select({ state: externalEffect.state, attempts: externalEffect.attempts })
      .from(externalEffect)
      .where(eq(externalEffect.id, row.id))
      .get();
    expect(stored).toEqual({ state: 'failed', attempts: 1 });

    await service.shutdown();
    const restarted = createImService({
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      box: s.secretBox,
      user: s.user,
      env: env(),
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
      adapters: { slack: adapter, wechat: wechatAdapterFake },
    });
    const afterRestart = restarted.listConnections(s.team.id).find((c) => c.id === wechat.id);
    expect(afterRestart?.lastSendErrorReason).toBe('wechat-needs-inbound');
    expect(afterRestart?.lastSendError).toContain('prepare failed');

    await restarted.reconnectConnection(s.team.id, wechat.id);
    expect(
      restarted.listConnections(s.team.id).find((c) => c.id === wechat.id)?.lastSendErrorReason,
    ).toBeNull();
    await restarted.shutdown();
  });
});

describe('legacy retired platform rows in DB', () => {
  test('ignores legacy telegram and imessage connections and pairing requests on resume and listing', async () => {
    adapters.wechat = wechatAdapterFake;
    const wechat = await service.createConnection(s.team.id, 'wechat', {
      token: 'wx-token',
      ilinkBotId: 'bot',
    });
    const now = nowMs();
    s.db.run(sql`
      INSERT INTO im_connection (id, teamId, userId, platform, accountLabel, secretCipher, pairedSenders, status, createdAt, updatedAt)
      VALUES
        ('legacy-tg', ${s.team.id}, ${s.user.id}, 'telegram', '@old_bot', 'cipher', '[]', 'ready', ${now}, ${now}),
        ('legacy-imsg', ${s.team.id}, ${s.user.id}, 'imessage', 'Old Mac', 'cipher', '[]', 'ready', ${now}, ${now})
    `);
    s.db.run(sql`
      INSERT INTO im_pairing_request (id, connId, senderId, senderName, chatKey, status, requestedAt, createdAt, updatedAt)
      VALUES ('legacy-pair-1', 'legacy-tg', 'u-old', 'Old User', 'chat-old', 'pending', ${now}, ${now}, ${now})
    `);

    await service.shutdown();
    await service.resume();

    expect(service.listConnections(s.team.id).map((c) => c.id)).toEqual([wechat.id]);
    expect(service.listPairingRequests(s.team.id)).toEqual([]);
    const legacyRow = s.db.get<{ status: string }>(
      sql`SELECT status FROM im_connection WHERE id = 'legacy-tg'`,
    );
    expect(legacyRow?.status).toBe('ready');
    await expect(service.reconnectConnection(s.team.id, 'legacy-tg')).rejects.toMatchObject({
      status: 400,
    });
  });
});
