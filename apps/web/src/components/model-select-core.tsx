import {
  ACCOUNT_VENDOR_NAMES,
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  acpAgentIdFromProvider,
  DOUBAO_ACP_AGENT_ID,
  MODEL_SOURCE_RUNTIME_LABELS,
  type ModelSourceRuntime,
} from '@cairn/shared';
import type { ModelOption } from '../fixtures/records.js';

export const modelKey = (option: Pick<ModelOption, 'provider' | 'modelId'>) =>
  JSON.stringify([option.provider, option.modelId]);

const SERVER_VENDOR_OF_PI_PROVIDER: Readonly<Record<string, AccountVendor>> = {
  'openai-codex': 'codex',
  xai: 'xai',
  'github-copilot': 'copilot',
};

const VENDOR_OF_ACP_AGENT: Readonly<Record<string, AccountVendor>> = {
  [DOUBAO_ACP_AGENT_ID]: 'doubao',
};

export function vendorOfOption(
  option: Pick<ModelOption, 'runtime' | 'provider'>,
): AccountVendor | null {
  if (option.runtime === 'pi') return SERVER_VENDOR_OF_PI_PROVIDER[option.provider] ?? null;
  if (option.runtime === 'acp')
    return VENDOR_OF_ACP_AGENT[acpAgentIdFromProvider(option.provider) ?? ''] ?? null;
  return accountVendorOfHarnessRuntime(option.runtime);
}

export function modelGroupName(option: ModelOption): string {
  const vendor = vendorOfOption(option);
  if (vendor !== null) return ACCOUNT_VENDOR_NAMES[vendor];
  if (option.runtime === 'acp') {
    return option.providerLabel || acpAgentIdFromProvider(option.provider) || 'ACP';
  }
  return option.runtime === 'pi'
    ? option.providerLabel || (option.provider !== 'pi' ? option.provider : '')
    : (MODEL_SOURCE_RUNTIME_LABELS[option.runtime as ModelSourceRuntime] ?? option.runtime);
}
