import { askUserQuestionContentSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { answerChiefQuestion } from '../src/services/chief.js';
import { ASK_PARKED_REASON, cancelQuestion } from '../src/services/chief-question-store.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_ALWAYS_LOAD_TOOL_NAMES,
  COORDINATOR_CORE_TOOL_NAMES,
  type CoordinatorMcpDeps,
} from '../src/services/oar-coordinator-mcp.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { postProject } from './helpers.js';

registerChiefHarness();

const SAMPLE_QUESTIONS = [
  {
    header: '渲染链路',
    question: '原型预览走哪条路径？',
    options: [
      {
        label: '主对话 HTML 沙箱',
        description: '通过 attach_file 渲染交互预览',
        recommended: true,
      },
      { label: '纯文本描述', description: '仅文字说明' },
    ],
  },
];

function mcpDeps(overrides: Partial<CoordinatorMcpDeps> = {}): CoordinatorMcpDeps {
  return {
    db: H.s.db,
    store: oarWorkerDispatchOf(H.s.ctx).store,
    machineHub: H.s.machineHub,
    secretBox: H.s.secretBox,
    convHub: H.s.convHub,
    hub: H.s.hub,
    user: H.s.user,
    teamId: H.teamId,
    sessionId: 'coord-ask-user-test',
    threadId: H.threadId,
    projectId: null,
    attachmentsDir: H.s.attachmentsDir,
    dataDir: H.s.dataDir,
    ...overrides,
  };
}

function askUserTool(overrides: Partial<CoordinatorMcpDeps> = {}) {
  const tool = buildCoordinatorMcpTools(mcpDeps(overrides)).find(
    (item) => item.name === 'ask_user',
  );
  if (tool === undefined) {
    throw new Error('ask_user tool missing from buildCoordinatorMcpTools');
  }
  return tool;
}

describe('Coordinator MCP ask_user tool', () => {
  test('is registered in core and alwaysLoad Coordinator tool sets with alwaysLoad: true', () => {
    expect(COORDINATOR_CORE_TOOL_NAMES).toContain('ask_user');
    expect(COORDINATOR_ALWAYS_LOAD_TOOL_NAMES.has('ask_user')).toBe(true);
    const tool = askUserTool();
    expect(tool.alwaysLoad).toBe(true);
  });

  test('creates a pending Needs You card scoped to active turn projectId and resolves when answered', async () => {
    const projectId = await postProject(H.s.app, 'ask-user-project');
    const tool = askUserTool({
      turnProjectId: () => projectId,
      turnOwnerMessageIds: () => ['owner-msg-1'],
      turnId: () => 'turn-1',
      askUserParkMs: 5_000,
    });

    const pendingCall = tool.invoke({
      requestId: 'ask-coord-1',
      questions: SAMPLE_QUESTIONS,
    });

    await new Promise((resolve) => setTimeout(resolve, 25));

    const stored = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'ask-coord-1'))
      .get();
    expect(stored).toBeDefined();
    expect(stored?.threadId).toBe(H.threadId);
    expect(stored?.projectId).toBe(projectId);
    const parsedCard = askUserQuestionContentSchema.parse(JSON.parse(String(stored?.content)));
    expect(parsedCard.status).toBe('pending');
    expect(parsedCard.askedFor).toEqual(['owner-msg-1']);

    answerChiefQuestion(H.s.svc, H.teamId, {
      threadId: H.threadId,
      requestId: 'ask-coord-1',
      answers: [{ header: '渲染链路', choices: ['主对话 HTML 沙箱'] }],
    });

    const result = (await pendingCall) as {
      requestId: string;
      status: string;
      answer: string;
      answers: Array<{ header: string; choices?: string[] }>;
    };
    expect(result.requestId).toBe('ask-coord-1');
    expect(result.status).toBe('answered');
    expect(result.answer).toContain('主对话 HTML 沙箱');
    expect(result.answers).toEqual([{ header: '渲染链路', choices: ['主对话 HTML 沙箱'] }]);
  });

  test('parks past askUserParkMs and resumes in a new turn when answered later', async () => {
    const projectId = await postProject(H.s.app, 'ask-user-parked');
    const tool = askUserTool({
      turnProjectId: () => projectId,
      turnOwnerMessageIds: () => ['owner-msg-park'],
      askUserParkMs: 30,
    });

    const result = (await tool.invoke({
      requestId: 'ask-coord-park',
      questions: SAMPLE_QUESTIONS,
    })) as {
      requestId: string;
      parked?: boolean;
      reason?: string;
    };

    expect(result).toEqual({
      requestId: 'ask-coord-park',
      parked: true,
      reason: ASK_PARKED_REASON,
    });

    const stored = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'ask-coord-park'))
      .get();
    const parsedCard = askUserQuestionContentSchema.parse(JSON.parse(String(stored?.content)));
    expect(parsedCard.status).toBe('pending');
    expect(typeof parsedCard.parkedAt).toBe('number');
    expect(stored?.projectId).toBe(projectId);

    answerChiefQuestion(H.s.svc, H.teamId, {
      threadId: H.threadId,
      requestId: 'ask-coord-park',
      answers: [{ header: '渲染链路', choices: ['主对话 HTML 沙箱'] }],
    });

    const settled = askUserQuestionContentSchema.parse(
      JSON.parse(
        String(
          H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-coord-park')).get()
            ?.content,
        ),
      ),
    );
    expect(settled.status).toBe('answered');

    const resumedInputs = H.s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, H.threadId))
      .all();
    expect(resumedInputs).toHaveLength(1);
    expect(resumedInputs[0]?.content).toContain(`ask-user-parked（id: ${projectId}）`);
    expect(resumedInputs[0]?.ownerMessageIds).toEqual(['owner-msg-park', 'ask-coord-park']);
    expect(resumedInputs[0]?.content).toContain('主对话 HTML 沙箱');
  });

  test('unblocks promptly with cancelled: true when cancelled or when turnAbortSignal aborts', async () => {
    const cancelTool = askUserTool({ askUserParkMs: 5_000 });
    const cancellingCall = cancelTool.invoke({
      requestId: 'ask-coord-cancel',
      questions: SAMPLE_QUESTIONS,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    cancelQuestion(
      { db: H.s.db, convHub: H.s.convHub },
      { threadId: H.threadId, requestId: 'ask-coord-cancel', reason: 'owner dismissed' },
    );

    const cancelResult = await cancellingCall;
    expect(cancelResult).toMatchObject({
      requestId: 'ask-coord-cancel',
      cancelled: true,
    });

    const abortController = new AbortController();
    const abortTool = askUserTool({
      askUserParkMs: 5_000,
      turnAbortSignal: () => abortController.signal,
    });
    const abortingCall = abortTool.invoke({
      requestId: 'ask-coord-abort',
      questions: SAMPLE_QUESTIONS,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    abortController.abort('Stopped by owner');

    const abortResult = await abortingCall;
    expect(abortResult).toMatchObject({
      requestId: 'ask-coord-abort',
      cancelled: true,
    });
  });

  test('rejects invalid questions payloads with HttpError 400', async () => {
    const tool = askUserTool();

    let emptyErr: unknown;
    try {
      await tool.invoke({ questions: [] });
    } catch (error) {
      emptyErr = error;
    }
    expect(emptyErr).toBeInstanceOf(HttpError);
    expect((emptyErr as HttpError).status).toBe(400);

    let missingHeaderErr: unknown;
    try {
      await tool.invoke({
        questions: [{ question: 'Missing header', options: [{ label: 'A' }] }],
      });
    } catch (error) {
      missingHeaderErr = error;
    }
    expect(missingHeaderErr).toBeInstanceOf(HttpError);
    expect((missingHeaderErr as HttpError).status).toBe(400);
  });
});
