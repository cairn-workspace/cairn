import { t } from '../i18n';

export interface PhoneModelProviderInput {
  id: string;
  name: string;
  signedInCount: number;
  modelCount: number;
}

export interface PhoneModelAccountRow {
  readonly id: string;
  readonly title: string;
  readonly detailLabel: string;
  readonly level: 1;
  readonly titleFontPx: number;
  readonly subtitleFontPx: number;
  readonly rowMinHeightPt: number;
  readonly showStrayUnsignedLine: false;
}

export interface PhoneMachineRuntimeRowLayout {
  readonly rowPaddingPt: number;
  readonly rowGapPt: number;
  readonly buttonMinHeightPt: number;
  readonly stackActionsBelow: boolean;
}

export type PhoneVoiceSelectField = 'install_to' | 'engine' | 'model' | 'language';

export interface PhoneVoiceSelectControlSpec {
  readonly field: PhoneVoiceSelectField;
  readonly controlKind: 'system_menu';
  readonly minHeightPt: number;
}

export type PairedDeviceIconName = 'laptop' | 'smartphone' | 'server' | 'monitor' | 'cpu';

export function buildPhoneModelsAccountRows(
  providers: readonly PhoneModelProviderInput[],
): PhoneModelAccountRow[] {
  return providers.map((provider) => ({
    id: provider.id,
    title: provider.name,
    detailLabel:
      provider.signedInCount > 0 ? t('phoneSettings.accountCount', { count: provider.signedInCount }) : t('phoneSettings.signedOut'),
    level: 1,
    titleFontPx: 16,
    subtitleFontPx: 13,
    rowMinHeightPt: 52,
    showStrayUnsignedLine: false,
  }));
}

export function resolvePhoneMachineRuntimeRow(
  viewportWidthPt: number,
): PhoneMachineRuntimeRowLayout {
  return {
    rowPaddingPt: 14,
    rowGapPt: 10,
    buttonMinHeightPt: 44,
    stackActionsBelow: viewportWidthPt < 400,
  };
}

export function resolvePhoneVoiceSelectControl(
  field: PhoneVoiceSelectField,
): PhoneVoiceSelectControlSpec {
  return {
    field,
    controlKind: 'system_menu',
    minHeightPt: 44,
  };
}

export function resolvePairedDeviceIconName(platform: string): PairedDeviceIconName {
  switch (platform.trim().toLowerCase()) {
    case 'macos':
    case 'darwin':
      return 'laptop';
    case 'ios':
    case 'iphone':
    case 'ipad':
    case 'android':
      return 'smartphone';
    case 'linux':
      return 'server';
    case 'windows':
    case 'win32':
      return 'monitor';
    default:
      return 'cpu';
  }
}
