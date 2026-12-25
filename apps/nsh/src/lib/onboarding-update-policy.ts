import type { AppUpdatePhase } from "./app-update";

const MIN_REQUIRED_VERSION_RE = /(?:minRequiredVersion|min-required-version)\s*[:=]\s*v?(\d+\.\d+\.\d+)/i;

function parseSemver3(raw: string | null | undefined): [number, number, number] | null {
  if (!raw) return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function parseRequiredMinVersion(notes?: string | null): string | null {
  if (!notes) return null;
  const match = MIN_REQUIRED_VERSION_RE.exec(notes);
  return match ? match[1] : null;
}

export function isVersionBelowMinimum(current: string, minRequired?: string | null): boolean {
  const cur = parseSemver3(current);
  const req = parseSemver3(minRequired);
  if (!cur || !req) return false;
  for (let i = 0; i < 3; i += 1) {
    if (cur[i] !== req[i]) return cur[i] < req[i];
  }
  return false;
}

export type OnboardingUpdateMode = "hidden" | "mandatory-banner" | "post-onboarding-ready";

export function resolveOnboardingUpdateMode(input: {
  onboardingActive: boolean;
  phase: AppUpdatePhase;
  currentVersion: string;
  nextVersion: string | null;
  notes: string | null;
}): OnboardingUpdateMode {
  if (input.phase !== "ready" && input.phase !== "installing") {
    return "hidden";
  }
  if (!input.nextVersion) {
    return "hidden";
  }
  if (!input.onboardingActive) {
    return "post-onboarding-ready";
  }
  const minRequired = parseRequiredMinVersion(input.notes);
  return isVersionBelowMinimum(input.currentVersion, minRequired) ? "mandatory-banner" : "hidden";
}
