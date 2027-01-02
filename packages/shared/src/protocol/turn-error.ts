import { isAllowanceBillingOrQuotaErrorText } from '../models/allowance-exhausted.js';
import {
  CONNECTION_FAILURE_RE,
  isDiskFullFailure,
  isUnansweredFetch,
  RUNTIME_UPDATE_REQUIRED_RE,
} from './task-failure.js';

export const TURN_ERROR_KINDS = [
  'sign-in',
  'install',
  'no-model',
  'runtime-no-model',
  'mcp-startup',
  'interrupted',
  'turn-limit',
  'runtime-update',
  'connect',
  'key',
  'context',
  'model',
  'quota',
  'busy',
  'workspace-wait',
  'timeout',
  'provider',
  'disk',
  'unknown',
] as const;
export type TurnErrorKind = (typeof TURN_ERROR_KINDS)[number];

const RULES: readonly [TurnErrorKind, Pick<RegExp, 'test'>][] = [
  ['disk', { test: isDiskFullFailure }],
  ['no-model', /\bno_model\b|no keyed provider|has no model or chief context/i],
  ['runtime-no-model', /did not advertise model configuration/i],
  [
    'mcp-startup',
    /\bmcp server startup failed\b|\bmcp command must be an absolute executable path\b|\bfailed to start mcp\b|\bcairn host tools did not attach\b|\bmcp servers? (?:failed to start|could not start|did not become ready|did not connect)\b/i,
  ],
  [
    'interrupted',
    /\b(interrupted|restart_limit|faulted|orphaned|(?<!connection[ _])reset)\b|journal lost|server restarted|stream disconnected|executor lost|exited unexpectedly|worker exited|descendant cleanup could not be verified/i,
  ],
  ['turn-limit', /\bturn_limit\b/i],
  ['runtime-update', RUNTIME_UPDATE_REQUIRED_RE],
  ['connect', new RegExp(`NECP|${CONNECTION_FAILURE_RE.source}`, 'i')],
  [
    'key',
    /\b401\b|\b403\b|PERMISSION_DENIED|TOS_VIOLATION|(invalid|incorrect).{0,20}api key|unauthorized|authentication_error/i,
  ],
  [
    'context',
    /context.length|context_length_exceeded|maximum context|prompt is too long|too many tokens/i,
  ],
  ['model', /\b404\b|model_not_found|not available in your region|does not exist/i],
  ['quota', { test: isAllowanceBillingOrQuotaErrorText }],
  ['busy', /\b(429|503|529)\b|overloaded|no available accounts|rate.limit/i],
  ['timeout', /timed out|timeout|ETIMEDOUT/i],
  ['connect', { test: isUnansweredFetch }],
  ['interrupted', /\bauth_unavailable\b/i],
  ['provider', /\bmodel_error\b|\b[45]\d\d\b/],
];

export function turnErrorKind(message: string, failureCode?: string | null): TurnErrorKind {
  if (failureCode === 'workspace_busy') return 'workspace-wait';
  if (failureCode === 'signed_out') return 'sign-in';
  if (failureCode === 'not_installed') return 'install';
  if (failureCode === 'quota' || failureCode === 'rate_limited') return 'quota';
  for (const [kind, re] of RULES) if (re.test(message)) return kind;
  return 'unknown';
}
