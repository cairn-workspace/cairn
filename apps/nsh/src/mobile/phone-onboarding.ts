import { t } from '../i18n';

export type PhoneOnboardingStepId = 'connect_computer' | 'models' | 'tools';

export interface PhoneOnboardingStepSpec {
  readonly id: PhoneOnboardingStepId;
  readonly title: string;
  readonly useSystemAddButton: true;
  readonly required: boolean;
}

export interface PhoneServerConnectLayout {
  readonly inputMinHeightPt: number;
  readonly buttonMinHeightPt: number;
  readonly fieldGapPt: number;
  readonly horizontalPaddingPt: number;
  readonly useSystemButtons: true;
}

const ORDERED_STEPS: readonly PhoneOnboardingStepId[] = [
  'connect_computer',
  'models',
  'tools',
] as const;

export function resolvePhoneOnboardingSteps(input: {
  hasConnectedComputer: boolean;
}): PhoneOnboardingStepSpec[] {
  return [
    {
      id: 'connect_computer',
      title: t('phoneOnboarding.step.connectComputer'),
      useSystemAddButton: true,
      required: !input.hasConnectedComputer,
    },
    {
      id: 'models',
      title: t('phoneOnboarding.step.models'),
      useSystemAddButton: true,
      required: false,
    },
    {
      id: 'tools',
      title: t('phoneOnboarding.step.tools'),
      useSystemAddButton: true,
      required: false,
    },
  ];
}

export function advancePhoneOnboardingStep(
  current: PhoneOnboardingStepId,
): PhoneOnboardingStepId | 'done' {
  const index = ORDERED_STEPS.indexOf(current);
  if (index < 0 || index >= ORDERED_STEPS.length - 1) return 'done';
  return ORDERED_STEPS[index + 1] ?? 'done';
}

export function resolvePhoneServerConnectLayout(): PhoneServerConnectLayout {
  return {
    inputMinHeightPt: 48,
    buttonMinHeightPt: 48,
    fieldGapPt: 14,
    horizontalPaddingPt: 20,
    useSystemButtons: true,
  };
}
