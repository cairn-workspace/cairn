import { useChief, useMachines, useModelSources, useProjects, useProviders } from '../api/hooks.js';
import { toModelOptions } from '../api/mappers.js';
import { useModelRouting } from '../api/model-routing.js';
import { useLiveData } from '../api/provider.js';
import { useRoutingSettings } from '../api/routing-settings.js';
import { DelayedFirstRunBody } from '../components/loading-frames.js';
import { safeLocalStorage } from '../safe-storage.js';
import {
  coordinatorCanAnswer,
  modelSides,
  modelSourceCount,
  modelsConfirmed,
  type SetupProgress,
} from './first-run-checklist-model.js';
import { useMacPermissionsStep } from './mac-permissions-step.js';

export const FIRST_RUN_OPEN_KEY = 'cairn.firstRunOpen';
const FIRST_RUN_SKIPPED_KEY = 'cairn.firstRunSkipped';

export function firstRunRemembered(): boolean {
  return safeLocalStorage()?.getItem(FIRST_RUN_OPEN_KEY) === '1';
}

export function rememberFirstRun(open: boolean): void {
  try {
    if (open) safeLocalStorage()?.setItem(FIRST_RUN_OPEN_KEY, '1');
    else safeLocalStorage()?.removeItem(FIRST_RUN_OPEN_KEY);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

export function firstRunSkipped(): boolean {
  return safeLocalStorage()?.getItem(FIRST_RUN_SKIPPED_KEY) === '1';
}

export function setFirstRunSkipped(skipped: boolean): void {
  try {
    if (skipped) safeLocalStorage()?.setItem(FIRST_RUN_SKIPPED_KEY, '1');
    else safeLocalStorage()?.removeItem(FIRST_RUN_SKIPPED_KEY);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

export function FirstRunFrame() {
  return (
    <main
      data-testid="first-run-frame"
      aria-busy="true"
      className="flex h-full min-h-0 w-full min-w-0 bg-background"
    >
      <DelayedFirstRunBody />
    </main>
  );
}

export function useFirstRunSetup(options?: { onlyWhenEmpty?: boolean }) {
  const { live, teamId, instanceQuery } = useLiveData();
  const projectsQ = useProjects(teamId, live, { includeArchived: true });
  const needDetails =
    live &&
    (options?.onlyWhenEmpty === true
      ? projectsQ.data !== undefined && projectsQ.data.length === 0
      : true);
  const providersQ = useProviders(teamId, needDetails);
  const routingQ = useModelRouting(teamId, needDetails);
  const machinesQ = useMachines(teamId, needDetails);
  const chiefQ = useChief(teamId, needDetails);
  const settingsQ = useRoutingSettings(teamId, needDetails);
  const sourcesQ = useModelSources(teamId, needDetails);
  const mac = useMacPermissionsStep(live);
  const connections = routingQ.data === undefined ? undefined : (routingQ.data.connections ?? []);
  const models = modelSides(
    coordinatorCanAnswer(chiefQ.data),
    modelSourceCount(sourcesQ.data?.sources),
  );
  const settings = settingsQ.data;
  const failed =
    instanceQuery?.isError === true ||
    projectsQ.isError ||
    (projectsQ.data?.length === 0 &&
      (chiefQ.isError ||
        providersQ.isError ||
        routingQ.isError ||
        settingsQ.isError ||
        sourcesQ.isError));
  const progress: SetupProgress | undefined =
    failed || models === undefined || settings === undefined
      ? undefined
      : {
          models,
          confirmed: modelsConfirmed({ ...settings, rules: settings.rules ?? [] }),
          macPending: mac.pending === true,
        };
  return {
    mac,
    live,
    teamId,
    projects: live ? projectsQ.data?.length : undefined,
    progress,
    failed,
    connections: connections ?? [],
    providers: providersQ.data?.providers ?? [],
    machines: machinesQ.data ?? [],
    settings,
    options: toModelOptions(sourcesQ.data?.sources ?? []),
    claudeCodeFound: (sourcesQ.data?.sources ?? []).some(
      (source) => source.runtime !== 'pi' && source.installed,
    ),
  };
}
