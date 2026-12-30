import { asc, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, coordinatorInput, imTurnOrigin } from '../src/db/schema.js';
import { createImService, type ImService } from '../src/integrations/im/core.js';
import { setImRuntime } from '../src/integrations/im/runtime.js';
import type {
  ImAdapter,
  ImConnectionHandlers,
  ImEnv,
  ImInboundMessage,
  ImOutboundMessage,
} from '../src/integrations/im/types.js';
import {
  consumeCoordinatorInput,
  coordinatorTurnRow,
} from '../src/services/coordinator/coordinator-inputs.js';
import { claimPendingChiefStep } from '../src/services/coordinator/coordinator-steps.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer;
let service: ImService;
const session: { handlers: ImConnectionHandlers | null; sent: ImOutboundMessage[] } = {
  handlers: null,
  sent: [],
};
let messageSeq = 0;

const SENDER = 'wx-owner@im.wechat';

const wechatAdapter: ImAdapter = {
  platform: 'wechat',
  check: async () => ({ ok: true, accountLabel: 'WeChat' }),
  connect: async (_fields, h) => {
    session.handlers = h;
    return {
      send: async (msg) => {
        session.sent.push(msg);
      },
      stop: async () => {},
    };
  },
};

const env = (): ImEnv => ({
  fetch: (() => Promise.reject(new Error('offline'))) as typeof fetch,
  now: () => Date.now(),
  sleep: async () => {},
  connectSocket: () => {
    throw new Error('offline');
  },
});

const inbound = (text: string): ImInboundMessage => {
  messageSeq += 1;
  return {
    chat: { key: SENDER, kind: 'direct', title: null },
    sender: { id: SENDER, name: 'Owner' },
    text,
    images: [],
    files: [],
    messageId: `wx-msg-${messageSeq}`,
    mentioned: false,
  };
};

const emit = (text: string) => {
  session.handlers?.onMessage(inbound(text));
};

const allInputs = () =>
  s.db.select().from(coordinatorInput).orderBy(asc(coordinatorInput.createdAt), sql`rowid`).all();

const claimInput = (input: typeof coordinatorInput.$inferSelect) => {
  const thread = s.db
    .select({ projectId: chiefThread.projectId })
    .from(chiefThread)
    .where(eq(chiefThread.id, input.threadId))
    .get();
  const claimed = claimPendingChiefStep(s.db, coordinatorTurnRow(input, thread), {
    machineId: null,
  });
  expect(claimed).not.toBeNull();
  return claimed!;
};

beforeEach(async () => {
  s = bootServer({ vapidKeys: null });
  session.handlers = null;
  session.sent = [];
  messageSeq = 0;
  service = createImService({
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    convHub: s.convHub,
    box: s.secretBox,
    user: s.user,
    env: env(),
    attachmentsDir: s.attachmentsDir,
    reposDir: s.reposDir,
    adapters: { wechat: wechatAdapter },
  });
  setImRuntime(service.runtime);
  await service.createConnection(s.team.id, 'wechat', {
    token: 'wx-token',
    ilinkBotId: 'wx-bot',
  });
  emit('hi');
  const req = service.listPairingRequests(s.team.id)[0];
  if (req === undefined) throw new Error('expected pairing request');
  await service.decidePairingRequest(s.team.id, req.id, 'approved');
  // Clear pairing greeting state so tests start with a clean thread queue.
  s.db.delete(coordinatorInput).run();
  s.db.delete(chiefMessage).run();
  s.db.delete(imTurnOrigin).run();
  s.db.update(chiefThread).set({ activeRun: null }).run();
  session.sent = [];
});

afterEach(async () => {
  setImRuntime(null);
  await service.shutdown();
});

describe('s134: WeChat burst during a running turn is never swallowed', () => {
  test('second message arriving after first turn is claimed creates a separate pending turn and survives first turn completion', () => {
    session.handlers?.onMessage(inbound('帮我总结一下今天主频道里发生的事，用一句话。'));
    const [first] = allInputs();
    expect(first).toBeDefined();
    expect(first?.state).toBe('pending');
    expect(first?.conversationId).toBeNull();

    // Coordinator claims the first turn: conversationId + activeRun.stepId are set while state stays 'pending'.
    claimInput(first!);

    // Second WeChat message arrives while the first turn is still running.
    session.handlers?.onMessage(inbound('1+1 等于几？只回数字'));

    const rows = allInputs();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.id).toBe(first?.id);
    expect(rows[0]?.content).not.toContain('1+1');
    expect(rows[0]?.ownerMessageIds).toHaveLength(1);
    expect(rows[1]?.state).toBe('pending');
    expect(rows[1]?.conversationId).toBeNull();
    expect(rows[1]?.content).toContain('1+1 等于几？只回数字');
    expect(rows[1]?.ownerMessageIds).toHaveLength(1);

    // When the first turn finishes and consumes its own input, the second turn remains pending.
    consumeCoordinatorInput(s.db, first!.id);
    const afterConsume = allInputs();
    expect(afterConsume.find((r) => r.id === first?.id)?.state).toBe('consumed');
    expect(afterConsume.find((r) => r.id === rows[1]?.id)?.state).toBe('pending');
  });

  test('third message arriving while first is claimed and second is unread coalesces into the second turn only', () => {
    session.handlers?.onMessage(inbound('first question'));
    const [first] = allInputs();
    claimInput(first!);

    session.handlers?.onMessage(inbound('second question'));
    session.handlers?.onMessage(inbound('third question'));

    const rows = allInputs();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.content).toContain('first question');
    expect(rows[0]?.content).not.toContain('second question');
    expect(rows[0]?.content).not.toContain('third question');
    expect(rows[1]?.content).toContain('second question');
    expect(rows[1]?.content).toContain('third question');
    expect(rows[1]?.ownerMessageIds).toHaveLength(2);
  });

  test('two messages arriving before the first turn is claimed still coalesce into one turn', () => {
    session.handlers?.onMessage(inbound('msg one'));
    session.handlers?.onMessage(inbound('msg two'));

    const rows = allInputs();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.content).toContain('msg one');
    expect(rows[0]?.content).toContain('msg two');
    expect(rows[0]?.ownerMessageIds).toHaveLength(2);
  });
});
