import type {
  AntigravitySubscription,
  AntigravitySubscriptionModel,
} from './antigravity-subscription.js';
import type { ClaudeSubscription } from './claude-subscription.js';
import type { DevinSubscription } from './devin-subscription.js';
import type { SubscriptionCheck } from './subscription-check.js';

export interface ClaudeSubscriptionQuotaWindow {
  name: string;
  utilization: number;
  resetsAt: number | null;
  observedAt: number;
}

export interface SubscriptionQuotaWindow {
  name: string;
  utilization: number;
  resetsAt: number | null;
  observedAt: number;
}

export interface SubscriptionQuotaBalance {
  currency: string;
  total: number;
}

export type SubscriptionQuotaSource = 'vendor' | 'cairn';

export interface SubscriptionQuotaAccount {
  id: string;
  label: string;
  email?: string;
  identity?: string;
  plan?: string;
  state: string;
  machineId?: string;
  machineName?: string;
}

export interface SubscriptionQuota {
  source: SubscriptionQuotaSource;
  quotaStatus?: 'available' | 'unavailable';
  account?: SubscriptionQuotaAccount;
  windows: ClaudeSubscriptionQuotaWindow[];
  balances: SubscriptionQuotaBalance[];
  activity: {
    fiveHour: { runs: number; limited: number };
    sevenDay: { runs: number; limited: number };
    resetsAt: number | null;
  };
}

const DAY_MS = 86_400_000;

export function currentQuotaWindows(
  windows: readonly ClaudeSubscriptionQuotaWindow[],
  now: number,
): ClaudeSubscriptionQuotaWindow[] {
  return windows.filter((window) =>
    window.resetsAt === null ? window.observedAt > now - DAY_MS : window.resetsAt > now,
  );
}

export const ANTIGRAVITY_OAUTH_CIPHER_PREFIX = 'oauth-personal:';

export interface ClaudeSubscriptionListEntry extends ClaudeSubscription {
  state?: 'exhausted';
  cooldownUntil?: number | null;
  windows?: ClaudeSubscriptionQuotaWindow[];
  lastUsedAt?: number | null;
  stepsLast24h?: number | null;
  lastCheck?: SubscriptionCheck | null;
}

export interface DevinSubscriptionListEntry extends DevinSubscription {
  lastUsedAt?: number | null;
  stepsLast24h?: number | null;
  lastCheck?: SubscriptionCheck | null;
}

export interface AntigravityRunnerLogin {
  runnerId: string;
  name: string;
  online: boolean;
  status: 'ok' | 'missing_local_login' | 'unavailable';
  accountName?: string | null;
}

export interface AntigravitySubscriptionListEntry extends AntigravitySubscription {
  windows?: ClaudeSubscriptionQuotaWindow[];
  runnerName?: string | null;
  runnerLogin?: 'ok' | 'unavailable' | 'missing_local_login';
  runnerOffline?: boolean;
  runnerModels?: AntigravitySubscriptionModel[];
  runnerLogins?: AntigravityRunnerLogin[];
  lastUsedAt?: number | null;
  stepsLast24h?: number | null;
  lastCheck?: SubscriptionCheck | null;
}
