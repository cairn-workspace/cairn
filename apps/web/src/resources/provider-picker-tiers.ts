import type { PresetGroup } from '@cairn/shared';

type ProviderPickerSection = 'subscription' | 'vendor';

export function pickerSectionForGroup(group: PresetGroup): ProviderPickerSection {
  return group === 'subscription' ? 'subscription' : 'vendor';
}
