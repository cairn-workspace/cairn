import { PROVIDER_PRESET_IDS, PROVIDER_PRESET_META, type ProviderRecord } from '@cairn/shared';

export const BASE_URL_PLACEHOLDER = /\{[A-Za-z_]+\}/;

export function presetNeedsBaseUrlInput(defaultBaseUrl: string | undefined): boolean {
  if (defaultBaseUrl === undefined || defaultBaseUrl.trim() === '') return true;
  return BASE_URL_PLACEHOLDER.test(defaultBaseUrl);
}

const withoutTrailingSlash = (url: string) => url.trim().replace(/\/+$/, '');

export function ownerTypedBaseUrl(record: Pick<ProviderRecord, 'providerId' | 'baseUrl'>): boolean {
  if (!(PROVIDER_PRESET_IDS as readonly string[]).includes(record.providerId)) return true;
  const preset = Object.hasOwn(PROVIDER_PRESET_META, record.providerId)
    ? PROVIDER_PRESET_META[record.providerId]
    : undefined;
  if (presetNeedsBaseUrlInput(preset?.baseUrl)) return true;
  return withoutTrailingSlash(record.baseUrl) !== withoutTrailingSlash(preset?.baseUrl ?? '');
}
