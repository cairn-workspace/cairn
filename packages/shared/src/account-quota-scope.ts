import type { AccountVendor, MachineAccountUsageWindow } from './records/machine-capabilities.js';

export type AntigravityQuotaGroup = 'gemini' | '3p';

const GEMINI_MODEL_ID = /^(?:google\/)?(?:gemini|gemma)-|^tab_/i;
const THIRD_PARTY_MODEL_ID = /^(?:anthropic\/|openai\/)?(?:claude-|gpt-|o[134](?:-|$))/i;

const GROUP_OF_SCOPE_NAME: Readonly<Record<string, AntigravityQuotaGroup>> = {
  'gemini models': 'gemini',
  'claude and gpt models': '3p',
};

export function antigravityQuotaGroupOfModel(
  model: string | undefined,
): AntigravityQuotaGroup | null {
  const id = model?.trim();
  if (id === undefined || id === '') return null;
  if (GEMINI_MODEL_ID.test(id)) return 'gemini';
  if (THIRD_PARTY_MODEL_ID.test(id)) return '3p';
  return null;
}

function antigravityQuotaGroupOfWindow(
  window: Pick<MachineAccountUsageWindow, 'id' | 'scope'>,
): AntigravityQuotaGroup | null {
  if (window.id?.startsWith('gemini-')) return 'gemini';
  if (window.id?.startsWith('3p-')) return '3p';
  const scope = window.scope;
  if (scope === undefined || scope.kind === 'account') return null;
  return GROUP_OF_SCOPE_NAME[scope.name.trim().toLowerCase()] ?? null;
}

export function quotaWindowMetersModel(
  vendor: AccountVendor,
  window: Pick<MachineAccountUsageWindow, 'id' | 'scope'>,
  model: string | undefined,
): boolean {
  if (vendor !== 'antigravity') return true;
  const modelGroup = antigravityQuotaGroupOfModel(model);
  const windowGroup = antigravityQuotaGroupOfWindow(window);
  return modelGroup === null || windowGroup === null || modelGroup === windowGroup;
}
