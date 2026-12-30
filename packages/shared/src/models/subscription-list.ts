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
