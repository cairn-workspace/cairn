import { useMemo, useSyncExternalStore } from 'react';
import { useChiefThreads, useTasks } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { questionState } from '../chief/question-state.js';
import { withoutClosed } from '../fixtures/deletions.js';
import type { FixtureSet } from '../fixtures/records.js';
import { useArchivedProjectIds } from './project-archive.js';
import {
  promoteStartingTasks,
  type TasksView,
  tasksFromFixture,
  tasksFromQuery,
} from './tasks-sections.js';

export function useTasksView(fixture: FixtureSet): TasksView {
  const { live, teamId } = useLiveData();
  const tasksQ = useTasks(teamId, live);
  const threadsQ = useChiefThreads(teamId, live);
  const archived = useArchivedProjectIds(fixture);
  // A skipped question leaves every count (tab title, needs-you rows) as its card leaves, not when the undo window ends.
  const questionsVersion = useSyncExternalStore(
    questionState.subscribe,
    questionState.snapshot,
    () => 0,
  );
  return useMemo(() => {
    const tasks = live
      ? promoteStartingTasks(tasksFromQuery(tasksQ.data), threadsQ.data)
      : tasksFromFixture(withoutClosed(fixture.todos), fixture.chief?.stream ?? []);
    return {
      entries: tasks.entries.filter(({ todo }) => !archived.has(todo.projectId)),
      questions: tasks.questions.filter(
        ({ projectId, requestId }) =>
          (projectId === null || !archived.has(projectId)) &&
          !questionState.isDismissing(requestId),
      ),
    };
  }, [live, tasksQ.data, threadsQ.data, fixture, archived, questionsVersion]);
}
