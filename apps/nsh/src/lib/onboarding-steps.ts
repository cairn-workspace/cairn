export const DESKTOP_ONBOARDING_STEPS = ["welcome", "models", "tools", "permissions", "start"] as const;
export const PHONE_ONBOARDING_STEPS = ["models", "tools"] as const;

export type OnboardingStepId = (typeof DESKTOP_ONBOARDING_STEPS)[number];

export function getOnboardingSteps(isPhoneDevice: boolean): readonly OnboardingStepId[] {
  return isPhoneDevice ? PHONE_ONBOARDING_STEPS : DESKTOP_ONBOARDING_STEPS;
}

export function getInitialOnboardingStep(isPhoneDevice: boolean, paired: boolean): number {
  if (isPhoneDevice) return 0;
  return paired ? 1 : 0;
}
