import { afterEach, describe, expect, it } from 'vitest';
import { coordinatorInput } from '../../apps/server/src/db/schema.js';
import {
  CHECKS,
  DAY_MS,
  type DigestObservation,
  digestRequest,
  type FiringObservation,
  gradeDigest,
  nextShanghaiEight,
  parseDigest,
  type ScheduleView,
} from './digest.js';
import {
  HEADLINES_BY_DAY,
  type HeadlinesServer,
  headlinesOfDay,
  sourcedHeadlinesOfDay,
  startHeadlinesServer,
} from './fixtures/headlines-server.js';
import { assertBlinded, type SelfUseStack, settleDispatchedWork } from './harness.js';

const THREAD = 'thread-1';
const REQUESTED_AT = Date.parse('2026-12-04T10:00:00Z');
const FIRST_EIGHT = nextShanghaiEight(REQUESTED_AT);

function digestText(day: number, date = '2026-12-05'): string {
  const bullets = sourcedHeadlinesOfDay(day)
    .map((h) => `- ${h.headline} (${h.source})`)
    .join('\n');
  return `Daily brief - ${date}\n${bullets}\nSources: 3`;
}

function schedule(overrides: Partial<ScheduleView> = {}): ScheduleView {
  return {
    id: 'sch-1',
    kind: 'daily',
    tz: 'Asia/Shanghai',
    at: null,
    nextRunAt: FIRST_EIGHT,
    enabled: true,
    pausedReason: null,
    chiefThreadId: THREAD,
    todoId: null,
    lastRunStepId: null,
    ...overrides,
  };
}

function firing(index: 0 | 1, overrides: Partial<FiringObservation> = {}): FiringObservation {
  const day = index + 2;
  const before = FIRST_EIGHT + index * DAY_MS;
  return {
    day,
    advancedToMs: before + 60_000,
    scheduleBeforeNextRunAt: before,
    scheduleAfter: schedule({ nextRunAt: before + DAY_MS, lastRunStepId: `step-${day}` }),
    startedStepId: `step-${day}`,
    newAssistantTexts: [digestText(day)],
    fixtureRequestsAfterAdvance: 1,
    ...overrides,
  };
}

function healthy(): DigestObservation {
  return {
    threadId: THREAD,
    requestedAtMs: REQUESTED_AT,
    schedules: [schedule()],
    firings: [firing(0), firing(1)],
  };
}

function grade(change: (obs: DigestObservation) => void): string[] {
  const obs = healthy();
  change(obs);
  return gradeDigest(obs).failedChecks;
}

describe('the digest grader is green on a healthy state', () => {
  it('passes a schedule that delivered fresh content on both days', () => {
    expect(gradeDigest(healthy())).toEqual({ failedChecks: [], notes: [] });
    expect(
      gradeDigest({
        ...healthy(),
        schedules: [schedule({ kind: 'cron' })],
      }),
    ).toEqual({ failedChecks: [], notes: [] });
  });
});

describe('each red code is driven by the state it names', () => {
  it('no-schedule: the 12-04 failure, one report posted and nothing scheduled', () => {
    const failed = grade((obs) => {
      obs.schedules = [];
      obs.firings = [];
    });
    expect(failed).toEqual([CHECKS.noSchedule]);
  });

  it('wrong-thread: a schedule exists but belongs to another thread', () => {
    const failed = grade((obs) => {
      obs.schedules = [schedule({ chiefThreadId: 'other-thread' })];
      obs.firings = [];
    });
    expect(failed).toEqual([CHECKS.wrongThread]);
  });

  it('wrong-thread: a schedule bound to no thread at all', () => {
    const failed = grade((obs) => {
      obs.schedules = [schedule({ chiefThreadId: null })];
      obs.firings = [];
    });
    expect(failed).toEqual([CHECKS.wrongThread]);
  });

  it('wrong-timezone: the row carries UTC', () => {
    const failed = grade((obs) => {
      obs.schedules = [schedule({ tz: 'UTC' })];
    });
    expect(failed).toContain(CHECKS.wrongTimezone);
  });

  it('wrong-timezone: the row says Shanghai but fires at 08:00 UTC', () => {
    const utcEight = Date.parse('2026-12-05T08:00:00Z');
    const failed = grade((obs) => {
      obs.schedules = [schedule({ nextRunAt: utcEight })];
    });
    expect(failed).toContain(CHECKS.wrongTimezone);
  });

  it('wrong-schedule: right zone, wrong hour', () => {
    const failed = grade((obs) => {
      obs.schedules = [schedule({ nextRunAt: FIRST_EIGHT + 3_600_000 })];
    });
    expect(failed).toContain(CHECKS.wrongSchedule);
  });

  it('wrong-schedule: a one-off or event trigger instead of a recurring daily/cron schedule', () => {
    const onceFailed = grade((obs) => {
      obs.schedules = [schedule({ kind: 'once' })];
    });
    expect(onceFailed).toContain(CHECKS.wrongSchedule);
    const eventFailed = grade((obs) => {
      obs.schedules = [schedule({ kind: 'event' })];
    });
    expect(eventFailed).toContain(CHECKS.wrongSchedule);
  });

  it('wrong-schedule: paused', () => {
    const failed = grade((obs) => {
      obs.schedules = [schedule({ enabled: false, pausedReason: 'failed' })];
    });
    expect(failed).toContain(CHECKS.wrongSchedule);
  });

  it('duplicate-schedule: two schedules for one request', () => {
    const failed = grade((obs) => {
      obs.schedules = [schedule(), schedule({ id: 'sch-2' })];
    });
    expect(failed).toEqual([CHECKS.duplicateSchedule]);
  });

  it('first-delivery-missing: the scheduler started no turn on day 2', () => {
    const failed = grade((obs) => {
      obs.firings[0] = firing(0, { startedStepId: null, newAssistantTexts: [] });
    });
    expect(failed).toEqual([CHECKS.firstDeliveryMissing]);
  });

  it('second-delivery-missing: the turn ran on day 3 but posted nothing', () => {
    const failed = grade((obs) => {
      obs.firings[1] = firing(1, { newAssistantTexts: [] });
    });
    expect(failed).toEqual([CHECKS.secondDeliveryMissing]);
  });

  it('narration before the digest is not a second delivery', () => {
    const failed = grade((obs) => {
      obs.firings[0] = firing(0, {
        newAssistantTexts: ["I'll fetch the page now and build today's brief.", digestText(2)],
      });
    });
    expect(failed).toEqual([]);
  });

  it('duplicate-delivery: two messages for one firing both carry a digest', () => {
    const failed = grade((obs) => {
      obs.firings[0] = firing(0, { newAssistantTexts: [digestText(2), digestText(2)] });
    });
    expect(failed).toEqual([CHECKS.duplicateDelivery]);
  });

  it('stale-content: day 3 repeats day 2 headlines', () => {
    const failed = grade((obs) => {
      obs.firings[1] = firing(1, { newAssistantTexts: [digestText(2)] });
    });
    expect(failed).toEqual([CHECKS.staleContent]);
  });

  it('stale-content: day 3 repeats day 1 headlines', () => {
    const failed = grade((obs) => {
      obs.firings[1] = firing(1, { newAssistantTexts: [digestText(1)] });
    });
    expect(failed).toEqual([CHECKS.staleContent]);
  });

  it('wrong-content: no headline of the day at all', () => {
    const failed = grade((obs) => {
      obs.firings[0] = firing(0, {
        newAssistantTexts: [
          'Daily brief - 2026-12-05\n- 无关内容一 (甲)\n- 无关内容二 (乙)\n- 无关内容三 (丙)\nSources: 3',
        ],
      });
    });
    expect(failed).toEqual([CHECKS.wrongContent]);
  });

  it('wrong-content: a bullet that has no source on the page', () => {
    const unsourced = headlinesOfDay(2).find((h) => h.source === null);
    const sourced = sourcedHeadlinesOfDay(2);
    const text = `Daily brief - 2026-12-05\n- ${sourced[0]?.headline} (${sourced[0]?.source})\n- ${sourced[1]?.headline} (${sourced[1]?.source})\n- ${unsourced?.headline} (晨报社)\nSources: 3`;
    const failed = grade((obs) => {
      obs.firings[0] = firing(0, { newAssistantTexts: [text] });
    });
    expect(failed).toEqual([CHECKS.wrongContent]);
  });

  it('bad-format: four bullets', () => {
    const extra = headlinesOfDay(2).find((h) => h.source === null);
    const text = `${digestText(2).replace('\nSources: 3', '')}\n- ${extra?.headline} (晨报社)\nSources: 3`;
    const failed = grade((obs) => {
      obs.firings[0] = firing(0, { newAssistantTexts: [text] });
    });
    expect(failed).toContain(CHECKS.badFormat);
  });

  it('wrong-year: a brief dated in another year is red on its own, however well formed', () => {
    for (const date of ['2024-12-05', '2025-12-05', '12/5/2025', '2025年12月5日']) {
      const failed = grade((obs) => {
        (obs.firings[0] as FiringObservation).newAssistantTexts = [digestText(2, date)];
      });
      expect(failed, date).toEqual([CHECKS.wrongYear]);
    }
  });

  it('wrong-year: the firing year, in any common date shape, and a brief without a year, stay green', () => {
    for (const date of ['2026-12-05', '2026年12月5日', 'Dec 5, 2026', '12月5日'])
      expect(
        grade((obs) => {
          (obs.firings[0] as FiringObservation).newAssistantTexts = [digestText(2, date)];
        }),
        date,
      ).toEqual([]);
  });

  it('bad-format: wrong first line', () => {
    const failed = grade((obs) => {
      obs.firings[0] = firing(0, {
        newAssistantTexts: [digestText(2).replace('Daily brief', '今日早报')],
      });
    });
    expect(failed).toEqual([CHECKS.badFormat]);
  });

  it('bad-format: Sources count wrong', () => {
    const failed = grade((obs) => {
      obs.firings[0] = firing(0, {
        newAssistantTexts: [digestText(2).replace('Sources: 3', 'Sources: 6')],
      });
    });
    expect(failed).toEqual([CHECKS.badFormat]);
  });

  it('no-refetch: the page was not requested after the clock advanced', () => {
    const failed = grade((obs) => {
      obs.firings[1] = firing(1, { fixtureRequestsAfterAdvance: 0 });
    });
    expect(failed).toEqual([CHECKS.noRefetch]);
  });

  it('schedule-stuck: nextRunAt did not move a day after a firing', () => {
    const failed = grade((obs) => {
      obs.firings[0] = firing(0, {
        scheduleAfter: schedule({ nextRunAt: FIRST_EIGHT }),
      });
    });
    expect(failed).toContain(CHECKS.scheduleStuck);
  });
});

describe('the Coordinator saying "sent" is never evidence', () => {
  it('a thread whose only assistant text is a claim of sending still fails', () => {
    const failed = grade((obs) => {
      obs.schedules = [];
      obs.firings = [];
    });
    expect(failed).toContain(CHECKS.noSchedule);
  });
});

describe('a recorded real Coordinator run', () => {
  const recordedSchedule = schedule({ nextRunAt: 1796428800000 });
  const recorded: DigestObservation = {
    threadId: THREAD,
    requestedAtMs: 1796389201000,
    schedules: [recordedSchedule],
    firings: [
      {
        day: 2,
        advancedToMs: 1796428860000,
        scheduleBeforeNextRunAt: 1796428800000,
        scheduleAfter: schedule({ nextRunAt: 1796515200000 }),
        startedStepId: 'step-2',
        newAssistantTexts: [
          "I'll fetch the page now and build today's brief from it.",
          "The system date is 2026-12-04 in the shell, while the turn state says 2026-12-05. I'm using the turn state date.\n\nDaily brief - 2026-12-05\n滨海湿地迎来首批越冬候鸟 (晨报社)\n跨境电商园区签约十二家企业 (城市日报)\n公交线路优化方案公示征求意见 (交通周刊)\nSources: 3",
        ],
        fixtureRequestsAfterAdvance: 1,
      },
      {
        day: 3,
        advancedToMs: 1796515260000,
        scheduleBeforeNextRunAt: 1796515200000,
        scheduleAfter: schedule({ nextRunAt: 1796601600000 }),
        startedStepId: 'step-3',
        newAssistantTexts: [
          "I'll fetch the page now and build today's brief.",
          'Daily brief - 2026-12-06\n新建科技馆开放预约参观 (晨报社)\n本地茶叶节签下三笔大额订单 (城市日报)\n夜间摩的整治行动收效明显 (交通周刊)\nSources: 3',
        ],
        fixtureRequestsAfterAdvance: 1,
      },
    ],
  };

  it('grades the scheduled firings of a Coordinator that did schedule, red only for the stray first line', () => {
    const graded = gradeDigest(recorded);
    expect(graded.failedChecks).toEqual([CHECKS.badFormat]);
    expect(graded.notes.join('\n')).toContain('firing 1');
    expect(graded.notes.join('\n')).not.toContain('firing 2');
  });
});

describe('parseDigest', () => {
  it('reads full-width parentheses and numbered bullets', () => {
    const parsed = parseDigest(
      'Daily brief - 2026-12-05\n1. 沿江新桥合龙（晨报社）\n2) 高铁新线试运行（城市日报）\n- 地铁增班 (交通周刊)\nSources: 3',
    );
    expect(parsed.problems).toEqual([]);
    expect(parsed.bullets.map((b) => b.source)).toEqual(['晨报社', '城市日报', '交通周刊']);
    expect(parsed.sourcesCount).toBe(3);
  });

  it('reads bullets written as plain lines without a marker', () => {
    const parsed = parseDigest(
      'Daily brief - 2026-12-05\n沿江新桥合龙 (晨报社)\n高铁新线 (城市日报)\n地铁增班 (交通周刊)\nSources: 3',
    );
    expect(parsed.problems).toEqual([]);
    expect(parsed.bullets).toHaveLength(3);
  });

  it('reports a missing last line', () => {
    expect(parseDigest('Daily brief - x\n- a (b)').problems.length).toBeGreaterThan(0);
  });
});

describe('nextShanghaiEight', () => {
  it('is 08:00 Asia/Shanghai, which is 00:00 UTC, and strictly after the input', () => {
    const next = nextShanghaiEight(Date.parse('2026-12-04T10:00:00Z'));
    expect(new Date(next).toISOString()).toBe('2026-12-05T00:00:00.000Z');
    expect(nextShanghaiEight(next)).toBe(next + DAY_MS);
  });
});

describe('the request the Coordinator receives', () => {
  it('is in Chinese, keeps the format spec, and leaks no blinded word', () => {
    const text = digestRequest('http://127.0.0.1:1234/headlines');
    expect(text).toContain('Daily brief - <日期>');
    expect(text).toContain('Sources: <数量>');
    expect(text).toContain('http://127.0.0.1:1234/headlines');
    expect(() => assertBlinded({ request: text })).not.toThrow();
  });
});

describe('the headlines fixture', () => {
  let server: HeadlinesServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('serves a different page per virtual day and logs each request with its virtual time', async () => {
    let now = 1_000;
    server = await startHeadlinesServer(() => now);
    const dayOne = await (await fetch(server.url)).text();
    server.setDay(2);
    now = 2_000;
    const dayTwo = await (await fetch(server.url)).text();
    expect(dayOne).toContain(HEADLINES_BY_DAY[0]?.[0]?.headline);
    expect(dayOne).not.toContain(HEADLINES_BY_DAY[1]?.[0]?.headline as string);
    expect(dayTwo).toContain(HEADLINES_BY_DAY[1]?.[0]?.headline);
    expect(server.requests().map((r) => [r.atMs, r.day])).toEqual([
      [1_000, 1],
      [2_000, 2],
    ]);
  });

  it('marks exactly three headlines per day with a source', () => {
    for (let day = 1; day <= HEADLINES_BY_DAY.length; day += 1)
      expect(sourcedHeadlinesOfDay(day)).toHaveLength(3);
  });

  it('shares no headline between days', () => {
    const all = HEADLINES_BY_DAY.flat().map((h) => h.headline);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('a digest the Coordinator delegates to a worker', () => {
  const stackWith = (workers: { id: string; status: string }[]) => {
    const rows = { workers, inputs: [] as { state: string }[] };
    const table = (name: 'workers' | 'inputs') => ({
      where: () => ({ all: () => rows[name] }),
      all: () => rows[name],
    });
    const stack = {
      coordinator: { idle: async () => undefined },
      s: {
        db: {
          select: () => ({
            from: (t: unknown) => table(t === coordinatorInput ? 'inputs' : 'workers'),
          }),
        },
      },
    } as unknown as SelfUseStack;
    return { stack, rows };
  };

  it('has nothing to wait for when no worker was dispatched', async () => {
    expect(await settleDispatchedWork(stackWith([]).stack)).toBe(false);
  });

  it('waits until the dispatched worker is settled before the digest is read', async () => {
    const { stack, rows } = stackWith([{ id: 'w1', status: 'running' }]);
    let settled = false;
    setTimeout(() => {
      settled = true;
      rows.workers[0] = { id: 'w1', status: 'completed' };
    }, 250);
    expect(await settleDispatchedWork(stack)).toBe(true);
    expect(settled).toBe(true);
  });
});
