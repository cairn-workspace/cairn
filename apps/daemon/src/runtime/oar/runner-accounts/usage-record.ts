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

function usageWindowMergeKey(window: MachineAccountUsageWindow): string {
  return (window.id ?? window.name).trim();
}

/**
 * Merge newly observed live quota windows into existing cached windows.
 * Windows not mentioned in `observed` (for example model-scoped windows from an
 * active probe) are preserved intact.
 */
export function mergeObservedUsageWindows(
  existing: readonly MachineAccountUsageWindow[] | undefined,
  observed: readonly MachineAccountUsageWindow[],
): MachineAccountUsageWindow[] {
  const merged = new Map<string, MachineAccountUsageWindow>();
  const order: string[] = [];
  for (const win of existing ?? []) {
    const key = usageWindowMergeKey(win);
    if (!merged.has(key)) order.push(key);
    merged.set(key, {
      ...win,
      ...(win.scope !== undefined ? { scope: { ...win.scope } } : {}),
    });
  }
  for (const win of observed) {
    const key = usageWindowMergeKey(win);
    const prev = merged.get(key);
    if (!merged.has(key)) order.push(key);
    const durationMs = win.durationMs ?? prev?.durationMs;
    const scope = win.scope ?? prev?.scope;
    const resetsAt = win.resetsAt ?? prev?.resetsAt;
    merged.set(key, {
      name: win.name,
      ...(win.id !== undefined ? { id: win.id } : prev?.id !== undefined ? { id: prev.id } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(scope !== undefined ? { scope: { ...scope } } : {}),
      usedPercent: win.usedPercent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  return order
    .map((key) => merged.get(key))
    .filter((window): window is MachineAccountUsageWindow => window !== undefined);
}
