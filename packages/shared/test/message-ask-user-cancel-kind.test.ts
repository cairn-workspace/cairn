import { describe, expect, test } from 'vitest';
import {
  AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
  AGENT_TURN_END_REASON,
  OAR_TASK_ENDED_REASON,
} from '../src/protocol/agent-text.js';
import {
  ASK_USER_CANCEL_KINDS,
  askUserQuestionContentSchema,
  resolveAskUserCancelKind,
} from '../src/protocol/message.js';

const BASE_CARD = {
  kind: 'ask_user_question' as const,
  requestId: 'ask-cancel-kind-1',
  status: 'cancelled' as const,
  questions: [
    {
      header: '环境',
      question: '先跑哪套环境？',
      options: [{ label: '本地' }, { label: '预发布' }],
    },
  ],
  answers: null,
};

describe('ask_user cancelKind schema and resolver', () => {
  test('askUserQuestionContentSchema accepts and preserves each cancelKind as well as legacy rows without cancelKind', () => {
    for (const cancelKind of ASK_USER_CANCEL_KINDS) {
      const parsed = askUserQuestionContentSchema.parse({ ...BASE_CARD, cancelKind });
      expect(parsed.cancelKind).toBe(cancelKind);
    }
    const legacy = askUserQuestionContentSchema.parse({
      ...BASE_CARD,
      cancelReason: AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
    });
    expect(legacy.cancelKind).toBeUndefined();
    expect(legacy.cancelReason).toBe(AGENT_ASK_CLOSED_BY_MESSAGE_REASON);
  });

  test('resolveAskUserCancelKind prefers explicit cancelKind over cancelReason', () => {
    expect(
      resolveAskUserCancelKind({
        cancelKind: 'superseded_by_message',
        cancelReason: 'custom reason',
      }),
    ).toBe('superseded_by_message');
    expect(
      resolveAskUserCancelKind({
        cancelKind: 'skipped',
        cancelReason: AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
      }),
    ).toBe('skipped');
  });

  test('resolveAskUserCancelKind maps legacy cancelReason strings accurately when cancelKind is absent', () => {
    expect(resolveAskUserCancelKind({ cancelReason: AGENT_ASK_CLOSED_BY_MESSAGE_REASON })).toBe(
      'superseded_by_message',
    );
    expect(resolveAskUserCancelKind({ cancelReason: OAR_TASK_ENDED_REASON })).toBe('task_ended');
    expect(resolveAskUserCancelKind({ cancelReason: AGENT_TURN_END_REASON })).toBe('turn_ended');
    expect(
      resolveAskUserCancelKind({
        cancelReason:
          '用户没有在卡片上回答，而是直接发了一条新消息，这张问题卡已关闭。按那条消息做；那条消息若不在你这一轮的输入里，就简短收尾结束本轮，它会作为下一轮开始。只有仍然需要这个答案时才再问一次。',
      }),
    ).toBe('superseded_by_message');
    expect(resolveAskUserCancelKind({ cancelReason: '任务已结束' })).toBe('task_ended');
    expect(resolveAskUserCancelKind({ cancelReason: '回合已结束' })).toBe('turn_ended');
    expect(resolveAskUserCancelKind({ cancelReason: '用户取消了本次提问' })).toBe('skipped');
    expect(resolveAskUserCancelKind({})).toBe('skipped');
  });
});
