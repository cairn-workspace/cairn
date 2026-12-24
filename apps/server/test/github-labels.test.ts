import { afterAll, describe, expect, test } from 'vitest';
import {
  githubLabel as githubLabelTable,
  project as projectTable,
  todoGithubLabel as todoGithubLabelTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newRecordId } from '../src/lib/ids.js';
import {
  assertGithubLabelsInProject,
  correctionFromGithubLabels,
  todoGithubLabelIds,
} from '../src/services/integrations/github-labels.js';
import { bootServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

describe('github-labels service', () => {
  test('lists todo label ids, validates project ownership, and detects correction labels', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const now = Date.now();
    const projectA = newRecordId();
    const projectB = newRecordId();
    const todoId = newRecordId();
    const bugLabelId = newRecordId();
    const correctionLabelId = newRecordId();
    const otherProjectLabelId = newRecordId();

    s.db
      .insert(projectTable)
      .values([
        { id: projectA, name: 'proj-a', teamId: s.team.id },
        { id: projectB, name: 'proj-b', teamId: s.team.id },
      ])
      .run();

    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId: projectA,
        title: 'labeled task',
        spec: '',
        phaseAt: now,
        seqNum: 1,
      })
      .run();

    s.db
      .insert(githubLabelTable)
      .values([
        { id: bugLabelId, projectId: projectA, name: 'bug' },
        { id: correctionLabelId, projectId: projectA, name: 'Correction' },
        { id: otherProjectLabelId, projectId: projectB, name: 'bug' },
      ])
      .run();

    s.db
      .insert(todoGithubLabelTable)
      .values([
        { todoId, labelId: bugLabelId },
        { todoId, labelId: correctionLabelId },
      ])
      .run();

    expect(todoGithubLabelIds(s.db, todoId).sort()).toEqual([bugLabelId, correctionLabelId].sort());
    expect(todoGithubLabelIds(s.db, 'missing-todo')).toEqual([]);

    expect(() => assertGithubLabelsInProject(s.db, projectA, [])).not.toThrow();
    expect(() =>
      assertGithubLabelsInProject(s.db, projectA, [bugLabelId, correctionLabelId]),
    ).not.toThrow();
    expect(() => assertGithubLabelsInProject(s.db, projectA, [otherProjectLabelId])).toThrow(
      HttpError,
    );
    expect(() => assertGithubLabelsInProject(s.db, projectA, ['nonexistent'])).toThrow(HttpError);

    expect(correctionFromGithubLabels(s.db, [])).toBe(false);
    expect(correctionFromGithubLabels(s.db, [bugLabelId])).toBe(false);
    expect(correctionFromGithubLabels(s.db, [bugLabelId, correctionLabelId])).toBe(true);
  });
});
