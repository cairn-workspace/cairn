import type { ChiefGetResponse, TeamRoutingSettings } from '@cairn/shared';

export const FIRST_RUN_STEP_IDS = ['models', 'machine'] as const;
export type FirstRunStepId = (typeof FIRST_RUN_STEP_IDS)[number];

export interface ModelSides {
  coordinator: boolean;
  tasks: boolean;
}

export interface FirstRunFacts {
  models: ModelSides | undefined;
  machinesReady: number | undefined;
}

export interface FirstRunStep {
  id: FirstRunStepId;
  done: boolean;
}

export function modelSourceCount(
  providers: readonly { id: string }[] | undefined,
  connections: readonly { id: string; available?: boolean | undefined }[] | undefined,
): number | undefined {
  if (providers === undefined || connections === undefined) return undefined;
  return (
    providers.length + connections.filter((connection) => connection.available !== false).length
  );
}

export function coordinatorCanAnswer(chief: ChiefGetResponse | undefined): boolean | undefined {
  if (chief === undefined) return undefined;
  return chief.agentActor != null && Boolean(chief.agentActor.modelId);
}

export function modelSides(
  canAnswer: boolean | undefined,
  modelSources: number | undefined,
): ModelSides | undefined {
  if (canAnswer === undefined || modelSources === undefined) return undefined;
  return { coordinator: canAnswer, tasks: modelSources > 0 };
}

export function bothSidesHaveModels(models: ModelSides): boolean {
  return models.coordinator && models.tasks;
}

export function firstRunSteps(facts: FirstRunFacts): FirstRunStep[] | null {
  const { models, machinesReady } = facts;
  if (models === undefined || machinesReady === undefined) return null;
  return [
    { id: 'models', done: bothSidesHaveModels(models) },
    { id: 'machine', done: machinesReady > 0 },
  ];
}

export function nextOpenStep(steps: readonly FirstRunStep[] | null): FirstRunStepId | null {
  return steps?.find((step) => !step.done)?.id ?? null;
}

export function resolveLiveSetupStep({
  live,
  connected,
  anyError,
  models,
  machinesReady,
}: {
  live: boolean;
  connected: boolean;
  anyError: boolean;
  models: ModelSides | undefined;
  machinesReady: number | undefined;
}): { next: FirstRunStepId; models: ModelSides } | null {
  if (!live || !connected || anyError || models === undefined) return null;
  const next = nextOpenStep(firstRunSteps({ models, machinesReady }));
  return next === null ? null : { next, models };
}

export function firstRunComplete(steps: readonly FirstRunStep[] | null): boolean {
  return steps === null || steps.every((step) => step.done);
}

export type ModelStepId = 'models' | 'confirm';
export type SetupStepId = ModelStepId | 'mac';

export interface SetupProgress {
  models: ModelSides;
  confirmed: boolean;
  macPending?: boolean;
}

export function modelsConfirmed(settings: TeamRoutingSettings): boolean {
  const saved = new Set(settings.rules.map((rule) => rule.use));
  return saved.has('coordinator');
}

export function setupOpenStep(progress: SetupProgress): ModelStepId | null {
  if (!bothSidesHaveModels(progress.models)) return 'models';
  return progress.confirmed ? null : 'confirm';
}

export function resolvedSetupStep(
  progress: SetupProgress,
  options?: { reviewing?: boolean; returnToModels?: boolean },
): SetupStepId | null {
  const natural = setupOpenStep(progress);
  if (natural === null) return progress.macPending === true ? 'mac' : null;
  if (options?.reviewing === true) return 'models';
  if (options?.returnToModels === true && natural === 'confirm') return 'models';
  return natural;
}

export function canSelectSetupStep(
  target: SetupStepId,
  open: SetupStepId,
  progress: SetupProgress,
  reviewing: boolean,
): boolean {
  if (target === open || target === 'mac' || open === 'mac') return false;
  if (target === 'models') return open === 'confirm';
  return !reviewing && setupOpenStep(progress) === 'confirm';
}

export function modelSourceKeys(
  providers: readonly { id: string }[],
  connections: readonly { id: string; available?: boolean | undefined }[],
): readonly string[] {
  return [
    ...providers.map((provider) => `provider:${provider.id}`),
    ...connections
      .filter((connection) => connection.available !== false)
      .map((connection) => `connection:${connection.id}`),
  ];
}

export function hasAddedModelSource(
  baseline: readonly string[],
  current: readonly string[],
): boolean {
  const known = new Set(baseline);
  return current.some((key) => !known.has(key));
}

export function holdFirstRunFrame(input: {
  setupHome: boolean;
  decision: boolean | undefined;
  projects: number | undefined;
  remembered: boolean;
  failed: boolean;
  skipped?: boolean | undefined;
}): boolean {
  if (input.skipped === true) return false;
  if (!input.setupHome || input.decision !== undefined || input.failed) return false;
  return input.remembered || input.projects === 0;
}

export function setupShown(input: {
  projects: number | undefined;
  progress: SetupProgress | undefined;
  macPending?: boolean | undefined;
  skipped?: boolean | undefined;
}): boolean | undefined {
  if (input.projects === undefined) return undefined;
  if (input.skipped === true && input.macPending !== true) return false;
  if (input.projects > 0) return input.macPending === true;
  if (input.progress === undefined) return undefined;
  return resolvedSetupStep(input.progress) !== null;
}

export function projectCreationBlocked(input: {
  projects: number | undefined;
  progress: SetupProgress | undefined;
  skipped?: boolean | undefined;
}): boolean {
  if (input.skipped === true) return false;
  if (input.projects === undefined || input.projects > 0 || input.progress === undefined) {
    return false;
  }
  return setupOpenStep(input.progress) !== null;
}
