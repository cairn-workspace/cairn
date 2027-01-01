import { chiefIdFormat } from '@cairn/shared';
import { afterAll, describe, expect, test } from 'vitest';
import {
  build as buildTable,
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  project as projectTable,
  todoRun as todoRunTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newRecordId } from '../src/lib/ids.js';
import {
  conversationTeamId,
  ownsConversation,
  requireTeamBuild,
  requireTeamConversation,
  requireTeamTodo,
} from '../src/runtime/tasks/tool-guards.js';
import { bootServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

describe('tool-guards service', () => {
  test('enforces team ownership across projects, todos, builds, and chief/build conversations', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const projectId = newRecordId();
    const todoId = newRecordId();
    const buildId = newRecordId();
    const chiefId = chiefIdFormat(s.user.id, s.team.id);
    const chiefThreadId = `chief-${newRecordId()}`;
    const now = Date.now();

    s.db
      .insert(projectTable)
      .values({ id: projectId, name: 'guard-proj', teamId: s.team.id })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Guard todo',
        spec: '',
        phaseAt: now,
        seqNum: 1,
      })
      .run();
    s.db
      .insert(buildTable)
      .values({
        id: buildId,
        todoId,
        withPlan: false,
        triggerSource: 'user',
        createdAt: now,
      })
      .run();
    s.db
      .insert(chiefTable)
      .values({
        id: chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        createdAt: now,
      })
      .run();
    s.db
      .insert(chiefThreadTable)
      .values({
        id: chiefThreadId,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'Guard thread',
        sessionId: newRecordId(),
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    expect(requireTeamTodo(s.db, todoId, s.team.id).id).toBe(todoId);
    expect(() => requireTeamTodo(s.db, todoId, 'other-team')).toThrow(HttpError);
    expect(() => requireTeamTodo(s.db, 'missing-todo', s.team.id)).toThrow(HttpError);

    expect(requireTeamBuild(s.db, buildId, s.team.id)).toEqual({ todoId });
    expect(() => requireTeamBuild(s.db, buildId, 'other-team')).toThrow(HttpError);
    expect(() => requireTeamBuild(s.db, 'missing-build', s.team.id)).toThrow(HttpError);

    expect(conversationTeamId(s.db, chiefThreadId)).toBe(s.team.id);
    expect(conversationTeamId(s.db, 'chief-missing')).toBeUndefined();
    expect(conversationTeamId(s.db, buildId)).toBe(s.team.id);
    expect(conversationTeamId(s.db, 'missing-build')).toBeUndefined();

    expect(ownsConversation(s.db, chiefThreadId, s.team.id)).toBe(true);
    expect(ownsConversation(s.db, chiefThreadId, 'other-team')).toBe(false);
    expect(ownsConversation(s.db, 'chief-missing', s.team.id)).toBe(false);
    expect(ownsConversation(s.db, buildId, s.team.id)).toBe(true);
    expect(ownsConversation(s.db, buildId, 'other-team')).toBe(false);

    expect(() => requireTeamConversation(s.db, buildId, s.team.id)).not.toThrow();
    expect(() => requireTeamConversation(s.db, buildId, 'other-team')).toThrow(HttpError);
    expect(() => requireTeamConversation(s.db, chiefThreadId, s.team.id)).not.toThrow();
    expect(() => requireTeamConversation(s.db, chiefThreadId, 'other-team')).toThrow(HttpError);
    expect(() => requireTeamConversation(s.db, 'chief-missing', s.team.id)).toThrow(HttpError);
  });

  test('enforces team ownership for OAR todo_run conversations without legacy build rows', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const projectId = newRecordId();
    const todoId = newRecordId();
    const runId = newRecordId();
    const now = Date.now();

    s.db
      .insert(projectTable)
      .values({ id: projectId, name: 'oar-guard-proj', teamId: s.team.id })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'OAR guard todo',
        spec: '',
        phaseAt: now,
        seqNum: 1,
      })
      .run();
    s.db.insert(todoRunTable).values({ todoId, runId, createdAt: now }).run();

    expect(requireTeamBuild(s.db, runId, s.team.id)).toEqual({ todoId });
    expect(() => requireTeamBuild(s.db, runId, 'other-team')).toThrow(HttpError);
    expect(conversationTeamId(s.db, runId)).toBe(s.team.id);
    expect(ownsConversation(s.db, runId, s.team.id)).toBe(true);
    expect(ownsConversation(s.db, runId, 'other-team')).toBe(false);
    expect(() => requireTeamConversation(s.db, runId, s.team.id)).not.toThrow();
    expect(() => requireTeamConversation(s.db, runId, 'other-team')).toThrow(HttpError);
  });
});
