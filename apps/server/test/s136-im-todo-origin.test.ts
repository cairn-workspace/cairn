import { imPlatformOfTranscriptRow } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  imConnection,
  imTurnOrigin,
  project as projectTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import { bindTaskWakeToChat, imChatOfTodo } from '../src/services/im/task-origin.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import { REPORT_PROVENANCE_PREFIX } from '../src/services/turn-provenance.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function dispatchTool(s: TestServer, threadId: string, projectId: string, machineId: string) {
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: {
      connectionId: () => 'conn-test',
      isConnected: (id: string) => id === machineId,
      onDisconnect: () => () => {},
      sendToMachine: () => true,
    },
    secretBox: s.secretBox,
    hub: s.hub,
    user: s.user,
    teamId: s.team.id,
    projectId,
    threadId,
    sessionId: `coord-session-${threadId}`,
    attachmentsDir: s.attachmentsDir,
  });
  const tool = tools.find((entry) => entry.name === 'dispatch_task');
  if (tool === undefined) throw new Error('dispatch_task is not offered');
  return async (args: Record<string, unknown>) =>
    (await tool.invoke(args)) as Record<string, unknown>;
}

describe('s136: dispatch_task preserves IM owner message origin for worker wake routing', () => {
  test('binds WeChat coordinatorInput ownerMessageIds onto todo.request and routes thread-report wakes back to im_turn_origin', async () => {
    const s = bootServer({ authToken: 'owner-token-s136-im' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'wechat-runner' });
    const at = nowMs();
    const threadId = `chief-${s.team.id}`;
    const projectId = 'proj-s136-wechat';
    const connId = 'conn-wechat-1';
    const chatKey = 'wx-chat-42';
    const senderId = 'wx-sender-owner';
    const imMessageId = 'im-wechat-msg-1';

    expect(imPlatformOfTranscriptRow(imMessageId)).toBe('wechat');

    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'release-notes',
        repoKind: 'local',
        localPath: '/tmp/release-notes',
      })
      .run();

    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: s.team.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Chief',
        sessionId: 'coord-session-s136',
        sessionOpenedAt: at,
        createdAt: at,
        updatedAt: at,
      })
      .onConflictDoNothing()
      .run();

    s.db
      .insert(imConnection)
      .values({
        id: connId,
        teamId: s.team.id,
        userId: s.user.id,
        platform: 'wechat',
        secretCipher: 's136-test-secret',
        status: 'ready',
        pairedSenders: [
          {
            id: senderId,
            chatKey,
            name: 'Owner WeChat',
            addedAt: at,
          },
        ],
        createdAt: at,
        updatedAt: at,
      })
      .run();

    const messageText = 'Check release notes and reply back on WeChat';
    s.db
      .insert(chiefMessage)
      .values({
        id: imMessageId,
        threadId,
        role: 'user',
        content: messageText,
        createdAt: at,
      })
      .run();

    s.db
      .insert(coordinatorInput)
      .values({
        id: 'coord-input-im-1',
        threadId,
        stepId: 'step-im-1',
        kind: 'initial',
        state: 'consumed',
        entryId: 'entry-im-1',
        content: `[wake:im] provenance=im:wechat:${connId}:${chatKey}\n${messageText}`,
        ownerMessageIds: [imMessageId],
        createdAt: at,
      })
      .run();

    const body = await dispatchTool(
      s,
      threadId,
      projectId,
      machineId,
    )({
      title: 'Check release notes',
      prompt: 'Inspect RELEASE-NOTES.md and summarize.',
      machineId,
      projectId,
    });

    const createdTodo = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, String(body.todoId)))
      .get();

    expect(createdTodo).toBeDefined();
    expect(createdTodo?.turnOrigin).toBe('woken');
    expect(createdTodo?.request).toEqual({
      segments: [
        {
          author: 'owner',
          sourceRef: null,
          text: messageText,
          source: {
            kind: 'chat',
            threadId,
            messageId: imMessageId,
            span: 'whole',
          },
        },
      ],
      siblings: [],
      difficulty: null,
      titleSource: 'coordinator',
      titleSourceRef: null,
    });

    expect(imChatOfTodo(s.db, createdTodo!.id)).toEqual({
      connId,
      chatKey,
      senderId,
    });

    const stepId = 'step-wake-1';
    bindTaskWakeToChat(s.db, {
      stepId,
      threadId,
      provenance: `${REPORT_PROVENANCE_PREFIX}${createdTodo!.id}`,
    });

    const boundOrigin = s.db
      .select()
      .from(imTurnOrigin)
      .where(eq(imTurnOrigin.stepId, stepId))
      .get();

    expect(boundOrigin).toMatchObject({
      stepId,
      threadId,
      connId,
      chatKey,
      senderId,
    });
  });
});
