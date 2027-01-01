import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, notification, project } from '../src/db/schema.js';
import { askQuestionContentOf } from '../src/runtime/coordinator/coordinator-question-store.js';
import {
  buildOarAppendSystemPrompt,
  forwardOarApproval,
  forwardOarQuestion,
  OAR_LIFECYCLE_NOTIFICATION_TYPE,
  type OarLifecycleTarget,
  OarSystemPromptReplacementError,
  oarQuestionOwnerAnswerTexts,
  routeOarLifecycleOutcome,
  settleOarApproval,
} from '../src/runtime/oar/oar-control-plane-hooks.js';
import { recordClientPresence } from '../src/runtime/tasks/thread-presence.js';
import { projectTurnContextTraced } from '../src/state/projects/project-instructions.js';
import { bootServer } from './helpers.js';

const QUESTIONS = [{ header: 'Scope', question: 'Which branch should this run on?', options: [] }];

function lifecycleTarget(teamId: string, id = 'task-1'): OarLifecycleTarget {
  return { id, teamId, title: 'Ship the slice', projectId: null, seqNum: 1 };
}

describe('OAR question forwarding', () => {
  test('owner references include uploaded images but exclude predefined labels', () => {
    const image = '![shot.png](attachment:team/shot.png)';
    const label = 'Use attachment:team/option.png';
    expect(
      oarQuestionOwnerAnswerTexts({
        questions: [{ options: [{ label }] }],
        answers: [{ choices: [label], attachments: [image] }],
      }),
    ).toEqual([image]);
  });

  test('an attachment cannot settle an approval even with an approval choice', () => {
    const s = bootServer();
    const deps = { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user };
    const card = forwardOarApproval(deps, {
      teamId: s.team.id,
      sessionId: 'approval',
      record: { requestId: 'approve' },
    });
    const input = { threadId: card.threadId, requestId: card.cardId };
    const answer = { header: 'Sensitive approval', choices: ['Approve'] };
    expect(() =>
      settleOarApproval(deps, {
        ...input,
        answers: [{ ...answer, attachments: [`![shot.png](attachment:${s.team.id}/shot.png)`] }],
      }),
    ).toThrow(/does not accept/);
    expect(settleOarApproval(deps, { ...input, answers: [answer] }).approved).toBe(true);
  });

  test('ask_user forwards straight to the owner thread as a pending question and notifies once', () => {
    const s = bootServer();
    const deps = { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user };

    const first = forwardOarQuestion(deps, {
      teamId: s.team.id,
      record: { kind: 'ask_user', requestId: 'oar-q-1', questions: QUESTIONS },
    });

    expect(first.created).toBe(true);
    expect(first.content.status).toBe('pending');
    expect(first.content.answers).toBeNull();
    expect(first.content.answeredBy).toBeUndefined();
    expect(first.content.requestId).toBe('oar-q-1');

    const cards = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'oar-q-1')).all();
    expect(cards).toHaveLength(1);
    expect(cards[0]?.threadId).toBe(first.threadId);
    const card = askQuestionContentOf(cards[0]?.content);
    expect(card?.status).toBe('pending');
    expect(card?.questions).toEqual(QUESTIONS);

    const notices = s.db
      .select()
      .from(notification)
      .where(eq(notification.entityId, first.threadId))
      .all();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.type).toBe('chief_message');
    expect(notices[0]?.readAt).toBeNull();

    const again = forwardOarQuestion(deps, {
      teamId: s.team.id,
      record: { kind: 'question', requestId: 'oar-q-1', questions: QUESTIONS },
    });
    expect(again.created).toBe(false);
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'oar-q-1')).all(),
    ).toHaveLength(1);
    expect(
      s.db.select().from(notification).where(eq(notification.entityId, first.threadId)).all(),
    ).toHaveLength(1);
  });

  test('a question record without questions is rejected instead of being answered by the Coordinator', () => {
    const s = bootServer();
    const deps = { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user };
    expect(() =>
      forwardOarQuestion(deps, {
        teamId: s.team.id,
        record: { kind: 'ask_user', requestId: 'oar-q-empty', questions: [] },
      }),
    ).toThrow(/no questions/);
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'oar-q-empty')).all(),
    ).toHaveLength(0);
  });

  test('forwardOarQuestion writes attachments atomically before the first SSE announce and merges on reask', () => {
    const s = bootServer();
    const deps = { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user };
    const published: Array<{ id: string; content: string }> = [];
    const first = forwardOarQuestion(deps, {
      teamId: s.team.id,
      sessionId: 'sess-atomic-merge',
      skipSanitize: true,
      record: {
        kind: 'ask_user',
        requestId: 'oar-q-att-1',
        questions: [
          {
            header: 'Review',
            question: 'Check [spec.html](attachment:att_1)?',
            options: [],
          },
        ],
        attachments: [
          {
            attachmentId: 'att_1',
            key: `${s.team.id}/att_1.html`,
            label: 'spec.html',
            ext: 'html',
            mimeType: 'text/html',
          },
        ],
      },
    });

    expect(first.created).toBe(true);
    expect(first.content.attachments?.map((a) => a.attachmentId)).toEqual(['att_1']);
    expect(first.content.questions[0]?.question).toBe('Check [spec.html](attachment:att_1)?');

    const unsubscribe = s.convHub.subscribe(first.threadId, {
      send: async (ev) => {
        const msg =
          'type' in ev && ev.type === 'message' && 'message' in ev
            ? (ev.message as { id?: string; content?: string })
            : null;
        if (msg?.id === first.requestId && typeof msg.content === 'string') {
          published.push({ id: msg.id, content: msg.content });
        }
      },
    });

    const reasked = forwardOarQuestion(deps, {
      teamId: s.team.id,
      sessionId: 'sess-atomic-merge',
      skipSanitize: true,
      record: {
        kind: 'ask_user',
        requestId: 'oar-q-att-2',
        questions: [
          {
            header: 'Review',
            question: 'Also check [chart.png](attachment:att_2)?',
            options: [],
          },
        ],
        attachments: [
          {
            attachmentId: 'att_2',
            key: `${s.team.id}/att_2.png`,
            label: 'chart.png',
            ext: 'png',
            mimeType: 'image/png',
          },
        ],
      },
    });
    unsubscribe();

    expect(reasked.requestId).toBe(first.requestId);
    expect(published).toHaveLength(1);
    const mergedPayload = askQuestionContentOf(published[0]!.content);
    expect(mergedPayload?.attachments?.map((a) => a.attachmentId)).toEqual(['att_2', 'att_1']);
    expect(mergedPayload?.questions[0]?.question).toBe('Also check [chart.png](attachment:att_2)?');
  });
});

describe('OAR lifecycle presence routing', () => {
  test('maps every lifecycle outcome to the existing notification vocabulary', () => {
    expect(OAR_LIFECYCLE_NOTIFICATION_TYPE).toEqual({
      waiting_approval: 'plan_ready',
      waiting_question: 'build_review',
      needs_attention: 'build_review',
      rate_limited: 'quota_wait',
      completed: 'todo_done',
      failed: 'todo_failed',
    });
  });

  test('an active desktop receives the outcome as a desktop delivery', () => {
    const s = bootServer();
    recordClientPresence(s.db, {
      userId: s.user.id,
      teamId: s.team.id,
      clientId: 'desk-1',
      kind: 'desktop',
      focused: false,
      activeThreadId: null,
      screenLocked: false,
      systemIdleSec: 0,
      canNotify: true,
      seq: 1,
      automation: false,
    });

    const result = routeOarLifecycleOutcome(
      { db: s.db, hub: s.hub, user: s.user, vapidKeys: s.vapidKeys },
      lifecycleTarget(s.team.id),
      'waiting_approval',
    );

    expect(result.decision).toEqual({ kind: 'desktop', clientId: 'desk-1' });
    expect(result.notificationType).toBe('plan_ready');
    expect(result.notification).toBeNull();
    expect(result.delivery).toEqual({ status: 'none', target: null, dueAt: null });
  });

  test('with nobody present the outcome routes away instead of pretending the owner read it', () => {
    const s = bootServer();
    const result = routeOarLifecycleOutcome(
      { db: s.db, hub: s.hub, user: s.user, vapidKeys: s.vapidKeys },
      lifecycleTarget(s.team.id, 'task-away'),
      'needs_attention',
    );

    expect(result.decision).toEqual({ kind: 'away' });
    expect(result.notificationType).toBe('build_review');
    expect(result.notification).toBeNull();
    expect(result.delivery).toEqual({ status: 'none', target: null, dueAt: null });
  });
});

describe('OAR append-only project instructions', () => {
  test('matches projectTurnContext parity and only appends', () => {
    const s = bootServer();
    s.db
      .insert(project)
      .values({
        id: 'proj-1',
        name: 'Demo',
        teamId: s.team.id,
        instructions: 'Always run the focused test before committing.',
      })
      .run();

    const scope = { teamId: s.team.id, agentId: null, projectId: 'proj-1' };
    const traced = projectTurnContextTraced(s.db, scope);
    expect(traced).not.toBeNull();

    const built = buildOarAppendSystemPrompt(s.db, scope);
    expect(built.replaced).toBe(false);
    expect(built.appendSystemPrompt).toBe(traced?.text);
    expect(built.appendSystemPrompt).toContain('Always run the focused test before committing.');

    const appended = buildOarAppendSystemPrompt(s.db, {
      ...scope,
      existingAppendSystemPrompt: 'EXISTING TEAM RULES',
    });
    expect(appended.appendSystemPrompt).toBe(`EXISTING TEAM RULES\n\n${traced?.text}`);
    expect(appended.appendSystemPrompt?.startsWith('EXISTING TEAM RULES')).toBe(true);
  });

  test('refuses to replace the worker system prompt', () => {
    const s = bootServer();
    expect(() =>
      buildOarAppendSystemPrompt(s.db, {
        teamId: s.team.id,
        agentId: null,
        projectId: null,
        systemPromptReplacement: 'You are a different agent now.',
      }),
    ).toThrow(OarSystemPromptReplacementError);
  });

  test('a project without instructions yields no append text and keeps an existing append intact', () => {
    const s = bootServer();
    const built = buildOarAppendSystemPrompt(s.db, {
      teamId: s.team.id,
      agentId: null,
      projectId: null,
      existingAppendSystemPrompt: 'KEEP ME',
    });
    expect(built.appendSystemPrompt).toBe('KEEP ME');
    expect(built.replaced).toBe(false);
  });
});
