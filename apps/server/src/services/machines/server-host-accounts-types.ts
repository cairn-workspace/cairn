import type {
  ProviderAuthStatus,
  ProviderLoginInteraction,
  ProviderLoginOptions,
} from '@botiverse/oar';
import {
  type AccountLoginPayload,
  type AccountVendor,
  PROVIDER_PRESET_LABELS,
  type ProviderApi,
  type ProviderModel,
} from '@cairn/shared';
import { HttpError } from '../../lib/errors.js';
import type { TeamStreamHub } from '../system/events.js';

export const SERVER_HOST_MACHINE_ID = 'server' as const;
export const SERVER_HOST_VENDORS = ['codex', 'xai', 'copilot'] as const;
export type ServerHostVendor = (typeof SERVER_HOST_VENDORS)[number];
export type ServerPiProviderId = 'openai-codex' | 'xai' | 'github-copilot';

export const SESSION_TTL_MS = 300_000;
export const TERMINAL_RETENTION_MS = 300_000;
export const RATE_WINDOW_MS = 60_000;
export const RATE_MAX_STARTS = 10;
export const JSON_CACHE_RACILY_CLEAN_MS = 20;

export interface ServerVendorCatalogEntry {
  readonly piProviderId: ServerPiProviderId;
  readonly label: string;
  readonly baseUrl: string;
  readonly api: ProviderApi;
}

export const SERVER_VENDOR_CATALOG: Readonly<Record<ServerHostVendor, ServerVendorCatalogEntry>> = {
  codex: {
    piProviderId: 'openai-codex',
    label: PROVIDER_PRESET_LABELS['openai-codex'],
    baseUrl: 'https://chatgpt.com/backend-api',
    api: 'openai-responses',
  },
  xai: {
    piProviderId: 'xai',
    label: PROVIDER_PRESET_LABELS.xai,
    baseUrl: 'https://api.x.ai/v1',
    api: 'openai-responses',
  },
  copilot: {
    piProviderId: 'github-copilot',
    label: PROVIDER_PRESET_LABELS['github-copilot'],
    baseUrl: 'https://api.individual.githubcopilot.com',
    api: 'openai-completions',
  },
};

export function isServerHostMachineId(machineId: string): boolean {
  return machineId === SERVER_HOST_MACHINE_ID;
}

export function isServerHostVendor(vendor: string): vendor is ServerHostVendor {
  return (SERVER_HOST_VENDORS as readonly string[]).includes(vendor);
}

export function requireServerHostVendor(vendor: AccountVendor): ServerHostVendor {
  if (!isServerHostVendor(vendor)) {
    throw new HttpError(
      400,
      `Account vendor "${vendor}" is not supported on the Coordinator server host (supported: codex, xai, copilot).`,
    );
  }
  return vendor;
}

export function serverVendorForPiProvider(providerId: string): ServerHostVendor | null {
  switch (providerId) {
    case 'openai-codex':
      return 'codex';
    case 'xai':
      return 'xai';
    case 'github-copilot':
      return 'copilot';
    default:
      return null;
  }
}

export interface MinimalPiProviderAuth {
  status(providerId: string): Promise<ProviderAuthStatus>;
  login(
    providerId: string,
    method: 'oauth' | 'api_key',
    interaction: ProviderLoginInteraction,
    options?: ProviderLoginOptions,
  ): Promise<ProviderAuthStatus>;
  logout(providerId: string): Promise<void>;
}

export type PiProviderAuthFactory = (paths: {
  readonly authPath: string;
  readonly modelsPath: string;
}) => Promise<MinimalPiProviderAuth>;

export interface StoredAccountMeta {
  readonly id: string;
  readonly label: string;
  readonly identity?: string;
  readonly paused: boolean;
  readonly limitedUntil?: number;
  readonly cooldownUntil?: number;
}

export interface StoredVendorState {
  readonly activeAccountId: string | null;
  readonly order: readonly string[];
  readonly accounts: Readonly<Record<string, StoredAccountMeta>>;
}

export interface PersistedServerAccountsFile {
  readonly version: 1;
  readonly deviceId: string;
  readonly vendors: Record<ServerHostVendor, StoredVendorState>;
}

export interface ServerLoginSession {
  readonly loginId: string;
  readonly teamId: string;
  readonly vendor: ServerHostVendor;
  state: AccountLoginPayload['state'];
  url?: string;
  userCode?: string;
  accountId?: string;
  error?: string;
  ttlTimer: ReturnType<typeof setTimeout>;
  readonly controller: AbortController;
  submitCode?: (code: string) => void;
  rejectCode?: (error: Error) => void;
}

export interface ActiveServerPiProvider {
  readonly vendor: ServerHostVendor;
  readonly accountId: string;
  readonly accountLabel: string;
  readonly providerId: ServerPiProviderId;
  readonly providerLabel: string;
  readonly baseUrl: string;
  readonly api: ProviderApi;
  readonly authHeader: boolean;
  readonly models: readonly ProviderModel[];
  readonly authEntry: Record<string, unknown>;
  readonly modelsProviderOverride?: Record<string, unknown>;
  readonly credentialFingerprint: string;
}

export interface ServerAccountsManagerOptions {
  readonly dataDir: string;
  readonly hub?: TeamStreamHub;
  readonly piProviderAuthFactory?: PiProviderAuthFactory;
  readonly onAccountsChanged?: () => void;
  readonly now?: () => number;
}
