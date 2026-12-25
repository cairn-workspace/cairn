export const ONBOARDING_SLO_MS: number;

export interface OnboardingSmokeStage {
  name: string;
  durationMs: number;
}

export interface OnboardingSmokeReport {
  ok: true;
  withinSlo: boolean;
  totalMs: number;
  budgetMs: number;
  deviceId: string;
  machineId: string;
  projectId: string;
  todoId: string;
  stages: OnboardingSmokeStage[];
}

export interface OnboardingSmokeOptions {
  serverUrl: string;
  ownerToken: string;
  environmentId?: string;
  budgetMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
  onCleanup?: () => Promise<void> | void;
}

export function runFreshMachineOnboardingSmoke(
  options: OnboardingSmokeOptions,
): Promise<OnboardingSmokeReport>;
