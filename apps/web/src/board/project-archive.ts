import { useMemo } from 'react';
import { useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { fixtureProjects, useFixtureArchiveEdits } from '../fixtures/project-archive-edits.js';
import type { FixtureSet } from '../fixtures/records.js';
import { isArchivedProject } from './archived-project.js';

export function useArchivedProjectIds(fixture: FixtureSet): ReadonlySet<string> {
  const { live, teamId } = useLiveData();
  const { data } = useProjects(teamId, live, { includeArchived: true });
  const edits = useFixtureArchiveEdits();
  return useMemo(() => {
    const projects = live ? (data ?? []) : fixtureProjects(fixture, edits);
    return new Set(projects.filter(isArchivedProject).map((project) => project.id));
  }, [live, data, fixture, edits]);
}
