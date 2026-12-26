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

export function compareSemverVersions(a: string | null | undefined, b: string | null | undefined): number | null {
  const va = parseSemver3(a);
  const vb = parseSemver3(b);
  if (!va || !vb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (va[i] !== vb[i]) return va[i] < vb[i] ? -1 : 1;
  }
  return 0;
}

export function isVersionBelowMinimum(current: string, minRequired?: string | null): boolean {
  const cmp = compareSemverVersions(current, minRequired);
  return cmp !== null && cmp < 0;
}

export type OnboardingUpdateMode = "hidden" | "mandatory-banner" | "post-onboarding-ready";

export function resolveOnboardingUpdateMode(input: {
  onboardingActive: boolean;
  phase: string;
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
