import { uiText } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, project as projectTable } from '../src/db/schema.js';
import { answerProposal } from '../src/services/actions/action-proposals.js';
import { executeAction } from '../src/services/actions/action-registry.js';
import { endingText, proposeAction } from '../src/services/actions/proposal-store.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { bootServer } from './helpers.js';

const HAN = /[\p{Script=Han}]/u;

function world() {
  const s = bootServer();
  s.db.insert(projectTable).values({ id: 'project-a', teamId: s.team.id, name: 'Alpha' }).run();
  s.db
    .insert(chief)
    .values({ id: 'chief-a', userId: s.user.id, teamId: s.team.id, createdAt: 1 })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: 'thread-a',
      chiefId: 'chief-a',
      userId: s.user.id,
      teamId: s.team.id,
      title: 'thread-a',
      createdAt: 1,
      updatedAt: 1,
      sessionId: 'thread-a',
      sessionOpenedAt: 1,
    })
    .run();
  return s;
}

function proposeDelete(s: ReturnType<typeof world>, locale?: 'en' | 'zh') {
  return executeAction(
    { db: s.db, reposDir: s.reposDir, ...(locale === undefined ? {} : { locale }) },
    {
      id: 'project.delete',
      input: { projectId: 'project-a' },
      actor: 'coordinator',
      surface: 'coordinator',
      teamId: s.team.id,
      threadId: 'thread-a',
      scopeProjectId: null,
    },
  );
}

function cardOf(s: ReturnType<typeof world>, proposalId: string) {
  return askQuestionContentOf(
    s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `approval-${proposalId}`))
      .get()?.content,
  );
}

describe('approval card localization', () => {
  test('builds an English card for an en reader with English decision buttons', () => {
    const s = world();
    try {
      const proposed = proposeDelete(s, 'en');
      if (proposed.status !== 'pending') throw new Error('expected a pending proposal');
      const question = cardOf(s, proposed.proposalId)?.questions[0];
      expect(question?.header).toBe('Approval');
      expect(question?.question).toBe(
        'Delete project "Alpha": its tasks, builds, chats and schedules are deleted with it, running work is stopped, and this cannot be undone.',
      );
      expect(HAN.test(question?.question ?? '')).toBe(false);
      expect(question?.options).toEqual([
        { label: 'Approve', decision: 'allow-once' },
        { label: 'Decline', decision: 'refuse' },
      ]);
    } finally {
      s.dispose();
    }
  });

  test('keeps the Chinese card byte-identical by default', () => {
    const s = world();
    try {
      const proposed = proposeDelete(s);
      if (proposed.status !== 'pending') throw new Error('expected a pending proposal');
      const question = cardOf(s, proposed.proposalId)?.questions[0];
      expect(question?.header).toBe('审批');
      expect(question?.question).toBe(
        '删除项目「Alpha」：它的任务、构建、对话和定时会一起删除，正在运行的工作会被移除，删除后无法恢复。',
      );
      expect(question?.options).toEqual([
        { label: '批准执行', decision: 'allow-once' },
        { label: '不执行', decision: 'refuse' },
      ]);
    } finally {
      s.dispose();
    }
  });

  test('records the settled choice and ending in the reader language', () => {
    const s = world();
    try {
      s.user.locale = 'en';
      const proposed = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'project-a',
        input: { projectId: 'project-a' },
        threadId: 'thread-a',
        scopeProjectId: null,
        locale: 'en',
        card: [
          {
            header: uiText('en', 'card.header.approval'),
            question: 'Delete project "Alpha"?',
            options: [
              { label: 'Approve', decision: 'allow-once' },
              { label: 'Decline', decision: 'refuse' },
            ],
          },
        ],
      });
      answerProposal(
        { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.user },
        {
          proposalId: proposed.proposalId,
          teamId: s.team.id,
          decision: 'refuse',
          decidedBy: s.user.id,
          viaCard: true,
          interactive: 'page',
        },
      );
      const card = cardOf(s, proposed.proposalId);
      expect(card?.cancelReason).toBe('You chose not to run it; nothing ran.');
      expect(HAN.test(card?.cancelReason ?? '')).toBe(false);
      expect(card?.answers?.[0]?.choices).toEqual([uiText('en', 'card.choice.refuse')]);
      expect(uiText('en', 'card.choice.refuse')).toBe('Decline');
    } finally {
      s.dispose();
    }
  });

  test('keeps every choice label and ending in both languages', () => {
    const keys = [
      'card.choice.approve',
      'card.choice.refuse',
      'card.choice.always',
      'card.choice.send',
      'card.choice.declineSend',
      'card.ending.refused',
      'card.ending.executed',
      'card.ending.failed',
      'card.ending.expired',
      'card.ending.superseded',
    ] as const;
    for (const key of keys) {
      expect(uiText('zh', key).length, key).toBeGreaterThan(0);
      expect(uiText('en', key), key).not.toMatch(HAN);
    }
    expect(endingText('zh', 'refused')).toBe('你选择了不执行，没有执行。');
    expect(endingText('zh', 'executed')).toBe('已按你的批准执行。');
    expect(uiText('zh', 'card.choice.approve')).toBe('批准执行');
    expect(uiText('zh', 'card.choice.refuse')).toBe('不执行');
  });
});
