export const ACP_PROVIDER_PREFIX = 'acp:';

export function isAcpProviderId(value: string | null | undefined): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith(ACP_PROVIDER_PREFIX) &&
    value.length > ACP_PROVIDER_PREFIX.length &&
    !value.includes('/')
  );
}

export function acpProviderId(agentId: string): string {
  return `${ACP_PROVIDER_PREFIX}${agentId}`;
}

export function acpAgentIdFromProvider(provider: string | null | undefined): string | null {
  if (!isAcpProviderId(provider)) return null;
  return provider.slice(ACP_PROVIDER_PREFIX.length);
}

export function formatAcpWireModel(agentId: string, modelId?: string | null): string {
  const trimmed = modelId?.trim() ?? '';
  if (trimmed === '' || trimmed === 'default' || trimmed === agentId) return agentId;
  if (trimmed.startsWith(`${agentId}/`)) return trimmed;
  return `${agentId}/${trimmed}`;
}

export function parseAcpWireModel(
  raw: string | null | undefined,
): { readonly agentId: string; readonly modelId?: string } | null {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '') return null;
  const unprefixed = trimmed.startsWith(ACP_PROVIDER_PREFIX)
    ? trimmed.slice(ACP_PROVIDER_PREFIX.length).trim()
    : trimmed;
  if (unprefixed === '') return null;
  const slash = unprefixed.indexOf('/');
  if (slash < 0) return { agentId: unprefixed };
  const agentId = unprefixed.slice(0, slash).trim();
  if (agentId === '') return null;
  const rest = unprefixed.slice(slash + 1).trim();
  return rest === '' || rest === 'default' ? { agentId } : { agentId, modelId: rest };
}
