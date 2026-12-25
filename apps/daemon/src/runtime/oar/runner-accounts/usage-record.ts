import type { AccountState, MachineAccountUsage, MachineAccountUsageWindow } from '@cairn/shared';

function usageWindowSortKey(window: MachineAccountUsageWindow): string {
  const scopeName =
    window.scope !== undefined && window.scope.kind !== 'account' ? window.scope.name : '';
  return JSON.stringify([
    window.id ?? '',
    window.name,
    window.scope?.kind ?? '',
    scopeName,
    window.durationMs ?? -1,
    window.resetsAt ?? '',
    window.usedPercent,
  ]);
}

function compareUsageWindows(a: MachineAccountUsageWindow, b: MachineAccountUsageWindow): number {
  const [keyA, keyB] = [usageWindowSortKey(a), usageWindowSortKey(b)];
  return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
}

export function canonicalUsageFingerprint(input: {
  readonly windows: readonly MachineAccountUsageWindow[];
  readonly state: AccountState;
  readonly plan: string | undefined;
  readonly identity: string | undefined;
}): string {
  return JSON.stringify({
    state: input.state,
    plan: input.plan ?? null,
    identity: input.identity ?? null,
    windows: [...input.windows].sort(compareUsageWindows),
  });
}

export function cloneUsage(usage: MachineAccountUsage): MachineAccountUsage {
  return {
    windows: usage.windows.map((window) => ({
      ...window,
      ...(window.scope !== undefined ? { scope: { ...window.scope } } : {}),
    })),
    updatedAt: usage.updatedAt,
  };
}
