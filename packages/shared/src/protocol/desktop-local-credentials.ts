import type { LocalProvider } from '../models/local-providers.js';

export interface DesktopSubscriptionInput {
  teamId: string;
  label: string;
}

export interface DesktopSubscriptionMetadata {
  id: string;
  label: string;
}

export interface DesktopProviderImportInput {
  teamId: string;
  providerIds: string[];
}

export type DesktopLocalProvider = Pick<LocalProvider, 'providerId' | 'label' | 'state' | 'source'>;

export type DesktopProviderImportResult =
  | { providerId: string; status: 'saved'; id: string; action: 'created' | 'updated' }
  | { providerId: string; status: 'missing' | 'unsupported' | 'failed' };
