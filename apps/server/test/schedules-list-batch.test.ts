import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefThread, project, schedule, todo } from '../src/db/schema.js';
import { listSchedules } from '../src/services/schedules/schedules.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

describe('listSchedules batching', () => {
  test('returns all 500 schedules with complete relations in constant SQL count', () => {
    const s = bootServer();
    servers.push(s);
    const now = Date.now();
    s.db
      .insert(project)
      .values([
        ...Array.from({ length: 40 }, (_, i) => ({
          id: `p${i}`,
          name: `Project ${i}`,
          teamId: s.team.id,
          evidenceStore: 'attachments' as const,
          archivedAt: null,
        })),
        {
          id: 'p-arch',
          name: 'Archived',
          teamId: s.team.id,
          evidenceStore: 'attachments' as const,
          archivedAt: now,
        },
      ])
      .run();
    s.db
      .insert(todo)
      .values(
        Array.from({ length: 250 }, (_, i) => ({
          id: `t${i}`,
          seqNum: i + 1,
          teamId: s.team.id,
          projectId: `p${i % 40}`,
          title: `Todo ${i}`,
          spec: '',
          phase: 'todo' as const,
          phaseAt: now,
          ownerId: s.user.id,
          createdBy: s.user.id,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .run();
    s.db
      .insert(chief)
      .values(
        Array.from({ length: 20 }, (_, i) => ({
          id: `chief-${i}`,
          teamId: s.team.id,
          userId: s.user.id,
          wakes: [],
          lastTurnAt: null,
          createdAt: now,
          tz: null,
        })),
      )
      .run();
    s.db
      .insert(chiefThread)
      .values(
        Array.from({ length: 20 }, (_, i) => ({
          id: `th${i}`,
          chiefId: `chief-${i}`,
          userId: s.user.id,
          teamId: s.team.id,
          sessionId: `sess-${i}`,
          sessionOpenedAt: now,
          projectId: i % 2 === 0 ? `p${i % 40}` : null,
          title: `Thread ${i}`,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .run();
    s.db
      .insert(schedule)
      .values([
        ...Array.from({ length: 250 }, (_, i) => ({
          id: `st${i}`,
          teamId: s.team.id,
          projectId: `p${i % 40}`,
          todoId: `t${i}`,
          chiefThreadId: null,
          kind: 'cron' as const,
          cron: '0 9 * * *',
          prompt: `p ${i}`,
          enabled: true,
          tz: 'Asia/Shanghai',
          createdAt: now,
          createdBy: s.user.id,
        })),
        ...Array.from({ length: 250 }, (_, i) => ({
          id: `sth${i}`,
          teamId: s.team.id,
          projectId: (i % 20) % 2 === 0 ? `p${(i % 20) % 40}` : null,
          todoId: null,
          chiefThreadId: `th${i % 20}`,
          kind: 'cron' as const,
          cron: '0 10 * * *',
          prompt: `q ${i}`,
          enabled: true,
          tz: 'Asia/Shanghai',
          createdAt: now,
          createdBy: s.user.id,
        })),
        {
          id: 's-arch',
          teamId: s.team.id,
          projectId: 'p-arch',
          todoId: null,
          chiefThreadId: 'th0',
          kind: 'cron' as const,
          cron: '0 11 * * *',
          prompt: 'arch',
          enabled: true,
          tz: 'Asia/Shanghai',
          createdAt: now,
          createdBy: s.user.id,
        },
      ])
      .run();
    let sqlCount = 0;
    const sqlite = (s.db as unknown as { $client: { prepare: (sql: string) => unknown } }).$client;
    const orig = sqlite.prepare.bind(sqlite);
    sqlite.prepare = (sqlText: string) => {
      sqlCount += 1;
      return orig(sqlText);
    };
    const times: number[] = [];
    let res = listSchedules(s.svc, s.team.id);
    const firstSql = sqlCount;
    for (let r = 0; r < 10; r += 1) {
      const t0 = performance.now();
      res = listSchedules(s.svc, s.team.id);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    expect(res).toHaveLength(500);
    expect(res.find((r) => r.id === 'st42')?.todo).toEqual({
      seqNum: 43,
      title: 'Todo 42',
      phase: 'todo',
      projectName: 'Project 2',
      ownerId: s.user.id,
    });
    expect(res.find((r) => r.id === 'sth4')?.thread).toEqual({
      id: 'th4',
      title: 'Thread 4',
      projectName: 'Project 4',
    });
    expect(res.find((r) => r.id === 'sth5')?.thread).toEqual({
      id: 'th5',
      title: 'Thread 5',
      projectName: '',
    });
    expect(firstSql).toBeLessThanOrEqual(8);
  });
});
