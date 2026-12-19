import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

const sendBuildSteerMock = vi.fn();

vi.mock('../src/services/tasks/build-steer.js', () => ({
  sendBuildSteer: (...args: unknown[]) => sendBuildSteerMock(...args),
}));

import { project as projectTable, todo as todoTable } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newRecordId } from '../src/lib/ids.js';
import type { BuildDeps } from '../src/services/tasks/build-core.js';
import { listSteps, messageTodo, sweepZombieQueuedTodos } from '../src/services/tasks/builds.js';
import { bootServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

beforeEach(() => {
  sendBuildSteerMock.mockReset();
});

describe('builds service', () => {
  test('messageTodo throws 404 for missing todo, returns posted:false when no build, and forwards steer with/without clientMessageId', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const deps = { db: s.db, hub: s.hub } as unknown as BuildDeps;

    const projectId = newRecordId();
    const todoNoBuild = newRecordId();
    const todoWithBuild = newRecordId();
    const buildId = newRecordId();
    s.db.insert(projectTable).values({ id: projectId, name: 'builds', teamId: s.team.id }).run();
    s.db
      .insert(todoTable)
      .values([
        {
          id: todoNoBuild,
          teamId: s.team.id,
          projectId,
          title: 'no build',
          spec: '',
          phaseAt: Date.now(),
          seqNum: 1,
          latestBuildId: null,
        },
        {
          id: todoWithBuild,
          teamId: s.team.id,
          projectId,
          title: 'with build',
          spec: '',
          phaseAt: Date.now(),
          seqNum: 2,
          latestBuildId: buildId,
        },
      ])
      .run();

    await expect(messageTodo(deps, s.team.id, 'missing-todo', 'hi')).rejects.toThrow(HttpError);
    await expect(messageTodo(deps, 'other-team', todoWithBuild, 'hi')).rejects.toThrow(HttpError);

    const noBuildRes = await messageTodo(deps, s.team.id, todoNoBuild, 'hi');
    expect(noBuildRes).toEqual({
      todoId: todoNoBuild,
      conversationId: null,
      posted: false,
      error: 'This todo has no build. Start a build before messaging its worker.',
    });
    expect(sendBuildSteerMock).not.toHaveBeenCalled();

    sendBuildSteerMock.mockResolvedValueOnce({ conversationId: 'conv-1', delivered: true });
    const resWithoutClientMsgId = await messageTodo(deps, s.team.id, todoWithBuild, 'hello');
    expect(resWithoutClientMsgId).toEqual({
      todoId: todoWithBuild,
      conversationId: 'conv-1',
      posted: true,
      delivered: true,
    });
    expect(sendBuildSteerMock).toHaveBeenNthCalledWith(
      1,
      deps,
      buildId,
      { content: 'hello' },
      { origin: 'user' },
    );

    sendBuildSteerMock.mockResolvedValueOnce({ conversationId: 'conv-1', delivered: false });
    const resWithClientMsgId = await messageTodo(
      deps,
      s.team.id,
      todoWithBuild,
      'hello again',
      'cmid-123',
    );
    expect(resWithClientMsgId).toEqual({
      todoId: todoWithBuild,
      conversationId: 'conv-1',
      posted: true,
      delivered: false,
    });
    expect(sendBuildSteerMock).toHaveBeenNthCalledWith(
      2,
      deps,
      buildId,
      { content: 'hello again', clientMessageId: 'cmid-123' },
      { origin: 'user' },
    );
  });

  test('sweepZombieQueuedTodos and listSteps return empty defaults', () => {
    const fakeDeps = {} as BuildDeps;
    expect(sweepZombieQueuedTodos(fakeDeps, 1234)).toBe(0);
    expect(listSteps(fakeDeps, 'build-1')).toEqual([]);
  });
});
