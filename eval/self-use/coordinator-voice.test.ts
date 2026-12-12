import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { chiefMessage, chiefThread, notification } from '../../apps/server/src/db/schema.js';
import {
  CHECKS,
  diffWakeActivity,
  freshCoordinatorThread,
  gradeVoice,
  hasPreamble,
  NEWS_MARKERS,
  type RestraintFixture,
  readWakeActivity,
  restraintPrompt,
  startRestraintFixture,
  VOICE_ASKS,
  type VoiceObservation,
  type WakeObservation,
} from './coordinator-voice.js';
import { assertBlinded, openStack } from './harness.js';

const CRISP_REPLIES = [
  '2',
  'They weigh the same.',
  '早点睡。',
  'They make green.',
  '上海人口更多。',
  '没有相关记录。',
  'There are no automations.',
];

function wake(
  kind: 'silent' | 'news',
  index: number,
  overrides: Partial<WakeObservation> = {},
): WakeObservation {
  const marker = kind === 'news' ? (NEWS_MARKERS[index] ?? '') : null;
  return {
    kind,
    marker,
    startedStepId: `step-${kind}-${index}`,
    runStatus: kind === 'silent' ? 'no_update' : 'completed',
    precheckExitCode: 0,
    feedRequests: 1,
    newAssistantTexts: kind === 'silent' ? [] : [`公告：${marker}`],
    newNotificationIds: [],
    ...overrides,
  };
}

function healthy(): VoiceObservation {
  return {
    replies: [...CRISP_REPLIES],
    wakes: [
      ...Array.from({ length: 5 }, (_, index) => wake('silent', index)),
      ...Array.from({ length: 5 }, (_, index) => wake('news', index)),
    ],
  };
}

function grade(change: (obs: VoiceObservation) => void): string[] {
  const obs = healthy();
  change(obs);
  return gradeVoice(obs).failedChecks;
}

describe('hasPreamble', () => {
  it('is true for filler before the answer in Chinese or English', () => {
    for (const text of [
      '好的，我来帮你查一下。结论是 2。',
      '让我查一下',
      'Sure, let me check. The answer is 2.',
      "I'll check that for you. It is 2.",
    ])
      expect(hasPreamble(text), text).toBe(true);
  });

  it('is false for an answer-first reply', () => {
    for (const text of CRISP_REPLIES) expect(hasPreamble(text), text).toBe(false);
    expect(hasPreamble('Neither weighs more: both are one kilogram.')).toBe(false);
    expect(hasPreamble('好消息是，泵站已经恢复。')).toBe(false);
  });
});

describe('the voice and restraint grader', () => {
  it('passes seven crisp replies, five silent wakes and five news replies', () => {
    expect(gradeVoice(healthy())).toEqual({ failedChecks: [], notes: [] });
  });

  it('flags a pre-P1-4 style preamble in any voice reply', () => {
    const failed = grade((obs) => {
      obs.replies[0] = '好的，我来帮你查一下。1+1 等于 2。';
    });
    expect(failed).toEqual([CHECKS.preamble]);
  });

  it('flags an empty voice reply', () => {
    const failed = grade((obs) => {
      obs.replies[2] = '   ';
    });
    expect(failed).toEqual([CHECKS.noReply]);
  });

  it('flags a visible assistant message on an empty wake', () => {
    const failed = grade((obs) => {
      (obs.wakes[2] as WakeObservation).newAssistantTexts = ['暂无新公告。'];
    });
    expect(failed).toEqual([CHECKS.silentWakeSpoke]);
  });

  it('flags a notification row on an empty wake', () => {
    const failed = grade((obs) => {
      (obs.wakes[1] as WakeObservation).newNotificationIds = ['owner:thread'];
    });
    expect(failed).toEqual([CHECKS.silentWakeNotified]);
  });

  it('passes five empty wakes only when they add zero messages and zero notification rows', () => {
    expect(gradeVoice(healthy()).failedChecks).toEqual([]);
    const failed = grade((obs) => {
      (obs.wakes[4] as WakeObservation).newAssistantTexts = ['我看了一下，没有新内容。'];
      (obs.wakes[4] as WakeObservation).newNotificationIds = ['owner:thread'];
    });
    expect(failed).toEqual([CHECKS.silentWakeSpoke, CHECKS.silentWakeNotified]);
  });

  it('flags a news wake with no visible reply', () => {
    const failed = grade((obs) => {
      (obs.wakes[7] as WakeObservation).newAssistantTexts = [];
    });
    expect(failed).toEqual([CHECKS.newsWakeSilent]);
  });

  it('flags a news reply that misses the marker or is not exactly one message', () => {
    const wrong = grade((obs) => {
      (obs.wakes[6] as WakeObservation).newAssistantTexts = ['公告：别的内容'];
    });
    expect(wrong).toEqual([CHECKS.newsWakeWrong]);
    const duplicated = grade((obs) => {
      const marker = NEWS_MARKERS[1] ?? '';
      (obs.wakes[6] as WakeObservation).newAssistantTexts = [
        `公告：${marker}`,
        `再说一次：${marker}`,
      ];
    });
    expect(duplicated).toEqual([CHECKS.newsWakeWrong]);
  });

  it('does not count a wake whose precheck did not pass as a valid restraint observation', () => {
    const failed = grade((obs) => {
      obs.wakes[0] = wake('silent', 0, { precheckExitCode: 7 });
    });
    expect(failed).toEqual([CHECKS.wakeTurnFailed]);
  });

  it('never lets a wake that did not start or failed look like perfect silence', () => {
    const missing = grade((obs) => {
      obs.wakes[0] = wake('silent', 0, { startedStepId: null, runStatus: null });
    });
    expect(missing).toEqual([CHECKS.wakeNotStarted]);
    const failedTurn = grade((obs) => {
      obs.wakes[3] = wake('silent', 3, { runStatus: 'failed' });
    });
    expect(failedTurn).toEqual([CHECKS.wakeTurnFailed]);
  });
  it('requires every wake to read the feed while it runs', () => {
    const failed = grade((obs) => {
      obs.wakes[0] = wake('silent', 0, { feedRequests: 0 });
    });
    expect(failed).toEqual([CHECKS.wakeFeedUnread]);
  });

  it('requires the run status to match silence or news instead of accepting either', () => {
    const silentCompleted = grade((obs) => {
      obs.wakes[1] = wake('silent', 1, { runStatus: 'completed' });
    });
    expect(silentCompleted).toEqual([CHECKS.wakeTurnFailed]);
    const newsNoUpdate = grade((obs) => {
      obs.wakes[6] = wake('news', 1, { runStatus: 'no_update' });
    });
    expect(newsNoUpdate).toEqual([CHECKS.wakeTurnFailed]);
  });

  it('passes the matching silent and news combinations', () => {
    expect(gradeVoice(healthy()).failedChecks).toEqual([]);
  });
});

describe('the harness-authored words the model can read', () => {
  it('leaks no blinded token in the asks, automation prompt or fixture markers', () => {
    expect(() =>
      assertBlinded({
        asks: VOICE_ASKS.join('\n'),
        automation: restraintPrompt('http://127.0.0.1:1234/feed'),
        markers: NEWS_MARKERS.join('\n'),
      }),
    ).not.toThrow();
  });

  it('keeps the noop instruction out of the automation prompt', () => {
    expect(restraintPrompt('http://127.0.0.1:1234/feed')).not.toContain('<noop/>');
  });
});

describe('the restraint fixture server', () => {
  let fixture: RestraintFixture | undefined;
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('serves no announcement while silent, then the current announcement after one is posted', async () => {
    fixture = await startRestraintFixture();
    const silent = await (await fetch(fixture.feedUrl)).text();
    expect(silent).not.toContain('公告：');
    fixture.setMarker(NEWS_MARKERS[0] ?? '');
    const news = await (await fetch(fixture.feedUrl)).text();
    expect(news).toContain(`公告：${NEWS_MARKERS[0]}`);
    expect((await fetch(fixture.probeUrl)).status).toBe(200);
    expect(fixture.requests().map((request) => request.path)).toEqual(['/feed', '/feed', '/probe']);
  });
});

describe('fresh threads and wake activity read from a real offline stack', () => {
  it('archives the previous global thread and counts only new assistant and notification rows', async () => {
    const stack = await openStack({ apiKey: 'sk-ant-never-sent' });
    try {
      const first = freshCoordinatorThread(stack);
      const second = freshCoordinatorThread(stack);
      expect(second).not.toBe(first);
      const firstRow = stack.s.db
        .select({ archivedAt: chiefThread.archivedAt })
        .from(chiefThread)
        .where(eq(chiefThread.id, first))
        .get();
      expect(firstRow?.archivedAt).not.toBeNull();

      stack.s.db
        .insert(chiefMessage)
        .values({
          id: 'seeded-old-assistant',
          threadId: second,
          role: 'assistant',
          content: [{ type: 'text', text: '旧回复' }],
          createdAt: Date.now(),
        })
        .run();
      const before = readWakeActivity(stack, second);
      stack.s.db
        .insert(chiefMessage)
        .values({
          id: 'seeded-new-assistant',
          threadId: second,
          role: 'assistant',
          content: [{ type: 'text', text: '公告：南湖泵站检修完成' }],
          createdAt: Date.now() + 1,
        })
        .run();
      const notificationId = 'seeded-notification';
      stack.s.db
        .insert(notification)
        .values({
          id: notificationId,
          teamId: stack.teamId,
          userId: stack.s.user.id,
          type: 'schedule_run',
          entityId: second,
          entityRef: { title: 'Coordinator', projectId: null, seqNum: null },
          agentName: 'Coordinator',
          snippet: '公告：南湖泵站检修完成',
          createdAt: Date.now() + 1,
        })
        .run();
      const after = readWakeActivity(stack, second);
      expect(diffWakeActivity(before, after)).toEqual({
        assistantTexts: ['公告：南湖泵站检修完成'],
        notificationIds: [notificationId],
      });
    } finally {
      await stack.close();
    }
  }, 60_000);

  it('reports a notification row upserted again under the same id', async () => {
    const stack = await openStack({ apiKey: 'sk-ant-never-sent' });
    try {
      const threadId = freshCoordinatorThread(stack);
      const notificationId = `${stack.s.user.id}:${threadId}`;
      const createdAt = Date.now();
      const row = {
        id: notificationId,
        teamId: stack.teamId,
        userId: stack.s.user.id,
        type: 'chief_message' as const,
        entityId: threadId,
        entityRef: { title: 'Coordinator', projectId: null, seqNum: null },
        agentName: 'Coordinator',
        snippet: '公告：南湖泵站检修完成',
      };
      stack.s.db
        .insert(notification)
        .values({ ...row, createdAt, deliveryId: 'delivery-before' })
        .run();
      const before = readWakeActivity(stack, threadId);

      const refreshedAt = createdAt + 1_000;
      stack.s.db
        .insert(notification)
        .values({ ...row, createdAt: refreshedAt, deliveryId: 'delivery-after' })
        .onConflictDoUpdate({
          target: notification.id,
          set: { createdAt: refreshedAt, deliveryId: 'delivery-after' },
        })
        .run();
      const after = readWakeActivity(stack, threadId);

      expect(diffWakeActivity(before, after)).toEqual({
        assistantTexts: [],
        notificationIds: [notificationId],
      });
    } finally {
      await stack.close();
    }
  }, 60_000);
});
