import type { PresetGroup } from '@cairn/shared';

export const PROVIDER_PICKER_SECTIONS = ['subscription', 'vendor'] as const;
export type ProviderPickerSection = (typeof PROVIDER_PICKER_SECTIONS)[number];

export function pickerSectionForGroup(group: PresetGroup): ProviderPickerSection {
  return group === 'subscription' ? 'subscription' : 'vendor';
}
