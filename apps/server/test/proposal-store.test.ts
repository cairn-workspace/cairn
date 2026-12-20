import { stripAllRecommendations, uiText } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  actionJournal,
  actionProposal,
  actionSubscriber,
  actionWakeOutbox,
  chief,
  chiefMessage,
  chiefThread,
  project as projectTable,
} from '../src/db/schema.js';
import {
  addSubscriber,
  CARD_ENDINGS,
  cardDigest,
  cardRow,
  closeProposal,
  endingText,
  journal,
  proposalCardId,
  proposeAction,
  settlePendingProposal,
} from '../src/services/actions/proposal-store.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { bootServer } from './helpers.js';

function setupWorld() {
  const s = bootServer();
  s.db.insert(projectTable).values({ id: 'proj-1', teamId: s.team.id, name: 'Demo' }).run();
  for (const [threadId, chiefId] of [
    ['thread-1', 'chief-1'],
    ['thread-2', 'chief-2'],
  ] as const) {
    s.db
      .insert(chief)
      .values({ id: chiefId, userId: s.user.id, teamId: s.team.id, createdAt: 1 })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        title: threadId,
        createdAt: 1,
        updatedAt: 1,
        sessionId: threadId,
        sessionOpenedAt: 1,
      })
      .run();
  }
  return s;
}

function sampleCard() {
  return [
    {
      header: '审批',
      question: '确认执行吗？',
      options: [{ label: '批准', recommended: true }, { label: '拒绝' }],
    },
  ];
}

function rowOf(s: ReturnType<typeof setupWorld>, proposalId: string) {
  const row = s.db.select().from(actionProposal).where(eq(actionProposal.id, proposalId)).get();
  if (!row) throw new Error(`missing proposal ${proposalId}`);
  return row;
}

describe('proposal-store', () => {
  test('endingText returns empty string only for pending status', () => {
    expect(endingText('zh', 'pending')).toBe('');
    expect(endingText('zh', 'executed')).toBe(CARD_ENDINGS.executed);
    expect(endingText('zh', 'refused')).toBe(CARD_ENDINGS.refused);
    expect(endingText('en', 'expired')).toBe(uiText('en', 'card.ending.expired'));
    expect(endingText('zh', 'superseded')).toBe(uiText('zh', 'card.ending.superseded'));
    expect(endingText('zh', 'failed')).toBe(uiText('zh', 'card.ending.failed'));
  });

  test('proposeAction handles omitted card, untrusted flag, deduplication, lost card, and superseding', () => {
    const s = setupWorld();
    try {
      const noCard = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'proj-no-card',
        input: { projectId: 'proj-no-card' },
        threadId: 'thread-1',
        scopeProjectId: 'proj-1',
        now: 100,
      });
      expect(noCard.created).toBe(true);
      const noCardRow = rowOf(s, noCard.proposalId);
      expect(JSON.parse(noCardRow.inputJson)).toEqual({ projectId: 'proj-no-card' });
      expect(s.db.transaction((tx) => cardRow(tx, noCard.proposalId))).toBeUndefined();

      const noCardRepeat = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'proj-no-card',
        input: { projectId: 'proj-no-card' },
        threadId: 'thread-2',
        scopeProjectId: null,
        now: 101,
      });
      expect(noCardRepeat).toEqual({ proposalId: noCard.proposalId, created: false });
      expect(
        s.db
          .select()
          .from(actionSubscriber)
          .where(eq(actionSubscriber.proposalId, noCard.proposalId))
          .all(),
      ).toHaveLength(2);

      const card = sampleCard();
      const withCard = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'proj-1',
        input: { projectId: 'proj-1' },
        threadId: 'thread-1',
        scopeProjectId: 'proj-1',
        card,
        untrusted: true,
        now: 200,
      });
      expect(withCard.created).toBe(true);
      const withCardStored = JSON.parse(rowOf(s, withCard.proposalId).inputJson);
      expect(withCardStored.untrustedTurn).toBe(true);
      expect(withCardStored.cardDigest).toBe(cardDigest(stripAllRecommendations(card)));

      const cardMessage = s.db.transaction((tx) => cardRow(tx, withCard.proposalId));
      expect(cardMessage).toBeDefined();
      const parsedCard = askQuestionContentOf(cardMessage?.content ?? '');
      expect(parsedCard?.status).toBe('pending');
      expect(parsedCard?.questions[0]?.options[0]?.recommended).toBeUndefined();

      const deduped = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'proj-1',
        input: { projectId: 'proj-1' },
        threadId: 'thread-2',
        scopeProjectId: null,
        card,
        untrusted: true,
        now: 201,
      });
      expect(deduped).toEqual({ proposalId: withCard.proposalId, created: false });

      s.db.transaction((tx) => {
        addSubscriber(tx, withCard.proposalId, 'thread-2', 'proj-1');
      });
      const updatedSub = s.db
        .select()
        .from(actionSubscriber)
        .where(eq(actionSubscriber.proposalId, withCard.proposalId))
        .all()
        .find((row) => row.threadId === 'thread-2');
      expect(updatedSub?.scopeProjectId).toBe('proj-1');

      s.db
        .delete(chiefMessage)
        .where(eq(chiefMessage.id, proposalCardId(withCard.proposalId)))
        .run();
      const recreated = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'proj-1',
        input: { projectId: 'proj-1' },
        threadId: 'thread-1',
        scopeProjectId: 'proj-1',
        card,
        untrusted: true,
        now: 210,
      });
      expect(recreated.created).toBe(true);
      expect(recreated.proposalId).not.toBe(withCard.proposalId);
      expect(rowOf(s, withCard.proposalId).status).toBe('superseded');

      const supersededByInput = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'proj-1',
        input: { projectId: 'proj-1', note: 'changed' },
        threadId: 'thread-1',
        scopeProjectId: 'proj-1',
        subscribe: false,
        now: 220,
      });
      expect(supersededByInput.created).toBe(true);
      expect(rowOf(s, recreated.proposalId).status).toBe('superseded');
      expect(
        s.db
          .select()
          .from(actionSubscriber)
          .where(eq(actionSubscriber.proposalId, supersededByInput.proposalId))
          .all(),
      ).toHaveLength(0);
    } finally {
      s.dispose();
    }
  });

  test('closeProposal writes localized choices for connector and non-connector actions and handles missing or settled cards', () => {
    const s = setupWorld();
    try {
      const cases = [
        {
          actionId: 'connector.cairn-mail.send',
          targetId: 'mail-1',
          decision: 'allow-once' as const,
          status: 'executed' as const,
          expectedChoice: uiText('zh', 'card.choice.send'),
        },
        {
          actionId: 'connector.cairn-mail.send',
          targetId: 'mail-2',
          decision: 'refuse' as const,
          status: 'refused' as const,
          expectedChoice: uiText('zh', 'card.choice.declineSend'),
        },
        {
          actionId: 'project.delete',
          targetId: 'proj-approve',
          decision: 'allow-once' as const,
          status: 'executed' as const,
          expectedChoice: uiText('zh', 'card.choice.approve'),
        },
        {
          actionId: 'project.delete',
          targetId: 'proj-always',
          decision: 'always' as const,
          status: 'executed' as const,
          expectedChoice: uiText('zh', 'card.choice.always'),
        },
        {
          actionId: 'project.delete',
          targetId: 'proj-refuse',
          decision: 'refuse' as const,
          status: 'refused' as const,
          expectedChoice: uiText('zh', 'card.choice.refuse'),
        },
      ];

      for (const [idx, item] of cases.entries()) {
        const created = proposeAction(s.db, {
          teamId: s.team.id,
          actionId: item.actionId,
          targetId: item.targetId,
          input: { target: item.targetId },
          threadId: 'thread-1',
          scopeProjectId: null,
          card: sampleCard(),
          locale: 'zh',
          now: 300 + idx * 10,
        });
        const card = s.db.transaction((tx) =>
          closeProposal(
            tx,
            rowOf(s, created.proposalId),
            item.status,
            item.decision,
            'user-1',
            305 + idx * 10,
            'zh',
          ),
        );
        expect(card).toEqual({
          threadId: 'thread-1',
          requestId: proposalCardId(created.proposalId),
        });
        const msg = s.db.transaction((tx) => cardRow(tx, created.proposalId));
        const content = askQuestionContentOf(msg?.content ?? '');
        expect(content?.status).toBe('answered');
        expect(content?.answers?.[0]?.choices).toEqual([item.expectedChoice]);
        expect(content?.cancelReason).toBe(endingText('zh', item.status));

        const repeated = s.db.transaction((tx) =>
          closeProposal(
            tx,
            rowOf(s, created.proposalId),
            item.status,
            item.decision,
            'user-1',
            306 + idx * 10,
            'zh',
          ),
        );
        expect(repeated).toBeNull();
      }

      const noCard = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'proj-empty-card',
        input: { projectId: 'proj-empty-card' },
        threadId: 'thread-1',
        scopeProjectId: null,
        now: 500,
      });
      const closedNoCard = s.db.transaction((tx) => {
        journal(tx, rowOf(s, noCard.proposalId), 'run', 501);
        return closeProposal(
          tx,
          rowOf(s, noCard.proposalId),
          'executed',
          'allow-once',
          null,
          501,
          'zh',
        );
      });
      expect(closedNoCard).toBeNull();
      expect(s.db.select().from(actionJournal).all()).toHaveLength(1);
      expect(
        s.db
          .select()
          .from(actionWakeOutbox)
          .where(eq(actionWakeOutbox.proposalId, noCard.proposalId))
          .all(),
      ).toHaveLength(1);

      const pendingForSettle = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'proj-settle',
        input: { projectId: 'proj-settle' },
        threadId: 'thread-1',
        scopeProjectId: null,
        card: sampleCard(),
        now: 600,
      });
      s.db.transaction((tx) => {
        settlePendingProposal(tx, s.team.id, 'project.delete', 'proj-settle', 'zh');
      });
      expect(rowOf(s, pendingForSettle.proposalId).status).toBe('executed');
    } finally {
      s.dispose();
    }
  });

  test('settledCardCreatedAt places answered cards after latest message and cancelled cards at the end of their turn', () => {
    const s = setupWorld();
    try {
      const answered = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'proj-time-answered',
        input: { projectId: 'proj-time-answered' },
        threadId: 'thread-1',
        scopeProjectId: null,
        card: sampleCard(),
        now: 1000,
      });
      s.db
        .insert(chiefMessage)
        .values({
          id: 'msg-later',
          threadId: 'thread-1',
          role: 'assistant',
          content: 'later message',
          projectId: null,
          createdAt: 1500,
        })
        .run();
      s.db.transaction((tx) => {
        closeProposal(
          tx,
          rowOf(s, answered.proposalId),
          'executed',
          'allow-once',
          'u1',
          1100,
          'zh',
        );
      });
      expect(s.db.transaction((tx) => cardRow(tx, answered.proposalId))?.createdAt).toBe(1501);

      const cancelledIsolated = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'proj-time-isolated',
        input: { projectId: 'proj-time-isolated' },
        threadId: 'thread-2',
        scopeProjectId: null,
        card: sampleCard(),
        now: 2000,
      });
      s.db.transaction((tx) => {
        closeProposal(
          tx,
          rowOf(s, cancelledIsolated.proposalId),
          'expired',
          null,
          null,
          2500,
          'zh',
        );
      });
      const isolatedCard = s.db.transaction((tx) => cardRow(tx, cancelledIsolated.proposalId));
      expect(isolatedCard?.createdAt).toBe(2000);
      expect(askQuestionContentOf(isolatedCard?.content ?? '')?.status).toBe('cancelled');

      const cancelledTurn = proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'proj-time-turn',
        input: { projectId: 'proj-time-turn' },
        threadId: 'thread-2',
        scopeProjectId: null,
        card: sampleCard(),
        now: 3000,
      });
      s.db
        .insert(chiefMessage)
        .values([
          {
            id: 'turn-assistant-1',
            threadId: 'thread-2',
            role: 'assistant',
            content: 'same turn',
            projectId: null,
            createdAt: 3100,
          },
          {
            id: 'next-user-1',
            threadId: 'thread-2',
            role: 'user',
            content: 'next turn',
            projectId: null,
            createdAt: 3200,
          },
          {
            id: 'next-assistant-1',
            threadId: 'thread-2',
            role: 'assistant',
            content: 'later turn',
            projectId: null,
            createdAt: 3500,
          },
        ])
        .run();
      s.db.transaction((tx) => {
        closeProposal(tx, rowOf(s, cancelledTurn.proposalId), 'superseded', null, null, 3900, 'zh');
      });
      expect(s.db.transaction((tx) => cardRow(tx, cancelledTurn.proposalId))?.createdAt).toBe(3101);
    } finally {
      s.dispose();
    }
  });
});
