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
const NOTICE_GROUP_WINDOW_IDS: ReadonlySet<string> = new Set(['gemini-quota', '3p-quota']);
const NOTICE_RESET_MATCH_TOLERANCE_MS = 60 * 60_000;

function noticeResetDistanceMs(
  win: MachineAccountUsageWindow,
  candidates: readonly MachineAccountUsageWindow[],
): number | null {
  if (win.resetsAt === undefined) return null;
  const targetMs = Date.parse(win.resetsAt);
  if (!Number.isFinite(targetMs)) return null;
  let best: number | null = null;
  for (const cand of candidates) {
    if (cand.resetsAt === undefined) continue;
    const candMs = Date.parse(cand.resetsAt);
    if (!Number.isFinite(candMs)) continue;
    const dist = Math.abs(candMs - targetMs);
    if (best === null || dist < best) best = dist;
  }
  return best !== null && best <= NOTICE_RESET_MATCH_TOLERANCE_MS ? best : null;
}

/**
 * Fold a group-level exhaustion notice into native usage buckets for the same model group
 * whose reset time is closest (never stamp a short-window reset onto the weekly bucket).
 * Returns null when no native bucket matches within tolerance, so the notice stays on its
 * own stable synthetic id and still merges by id across repeated notices.
 */
function foldGroupNoticeOntoNativeWindows(
  merged: Map<string, MachineAccountUsageWindow>,
  notice: MachineAccountUsageWindow,
): boolean {
  if (notice.id === undefined || !NOTICE_GROUP_WINDOW_IDS.has(notice.id)) return false;
  if (notice.scope?.kind !== 'models') return false;
  const scopeName = notice.scope.name;
  const nativeCandidates: { key: string; win: MachineAccountUsageWindow }[] = [];
  for (const [key, win] of merged) {
    if (win.id !== undefined && NOTICE_GROUP_WINDOW_IDS.has(win.id)) continue;
    if (win.scope?.kind === 'models' && win.scope.name === scopeName) {
      nativeCandidates.push({ key, win });
    }
  }
  const minDist = noticeResetDistanceMs(
    notice,
    nativeCandidates.map((c) => c.win),
  );
  if (minDist === null) return false;
  const noticeResetMs = notice.resetsAt !== undefined ? Date.parse(notice.resetsAt) : Number.NaN;
  for (const { key, win } of nativeCandidates) {
    const candMs = win.resetsAt !== undefined ? Date.parse(win.resetsAt) : Number.NaN;
    const dist =
      Number.isFinite(candMs) && Number.isFinite(noticeResetMs)
        ? Math.abs(candMs - noticeResetMs)
        : Number.POSITIVE_INFINITY;
    if (dist > minDist + 60_000) continue;
    merged.set(key, {
      ...win,
      usedPercent: notice.usedPercent,
      ...(notice.resetsAt !== undefined ? { resetsAt: notice.resetsAt } : {}),
    });
  }
  return true;
}

export interface UsageWindowInput {
  readonly id?: string;
  readonly name?: string;
  readonly label?: string;
  readonly durationMs?: number;
  readonly scope?: { readonly kind?: string; readonly name?: string };
  readonly usedPercent?: number;
  readonly usedRatio?: number;
  readonly resetsAt?: string;
}

export function normalizeUsageWindows(
  input: readonly UsageWindowInput[],
): MachineAccountUsageWindow[] {
  const out: MachineAccountUsageWindow[] = [];
  for (const w of input) {
    if (out.length >= 16) break;
    const pct =
      typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent)
        ? w.usedPercent
        : typeof w.usedRatio === 'number' && Number.isFinite(w.usedRatio)
          ? Math.round(w.usedRatio * 1000) / 10
          : null;
    if (pct === null) continue;
    const id =
      typeof w.id === 'string' && w.id.trim() !== '' ? w.id.trim().slice(0, 64) : undefined;
    const roundedDuration =
      typeof w.durationMs === 'number' && Number.isFinite(w.durationMs)
        ? Math.round(w.durationMs)
        : 0;
    const durationMs = roundedDuration > 0 ? roundedDuration : undefined;
    const rawScope = w.scope;
    const scope =
      rawScope?.kind === 'account'
        ? ({ kind: 'account' } as const)
        : (rawScope?.kind === 'model' || rawScope?.kind === 'models') &&
            typeof rawScope.name === 'string' &&
            rawScope.name.trim() !== ''
          ? ({ kind: rawScope.kind, name: rawScope.name.trim().slice(0, 64) } as const)
          : undefined;
    const trimmedName = typeof w.name === 'string' ? w.name.trim() : '';
    const trimmedLabel = typeof w.label === 'string' ? w.label.trim() : '';
    const name = (id ?? (trimmedName || trimmedLabel || 'window')).slice(0, 64);
    out.push({
      name,
      ...(id !== undefined ? { id } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(scope !== undefined ? { scope } : {}),
      usedPercent: Math.max(0, Math.min(100, pct)),
      ...(typeof w.resetsAt === 'string' && w.resetsAt.trim() !== ''
        ? { resetsAt: w.resetsAt.trim().slice(0, 64) }
        : {}),
    });
  }
  return out;
}

function isNoticeGroupPlaceholder(win: MachineAccountUsageWindow): boolean {
  return (
    win.id !== undefined && NOTICE_GROUP_WINDOW_IDS.has(win.id) && win.scope?.kind === 'models'
  );
}

export function mergeObservedUsageWindows(
  existing: readonly MachineAccountUsageWindow[] | undefined,
  observed: readonly MachineAccountUsageWindow[],
): MachineAccountUsageWindow[] {
  const nativeScopeNamesInObserved = new Set<string>();
  for (const win of observed) {
    if (isNoticeGroupPlaceholder(win)) continue;
    if (win.scope?.kind === 'models') nativeScopeNamesInObserved.add(win.scope.name);
  }

  const merged = new Map<string, MachineAccountUsageWindow>();
  const order: string[] = [];
  for (const win of existing ?? []) {
    if (
      isNoticeGroupPlaceholder(win) &&
      win.scope?.kind === 'models' &&
      nativeScopeNamesInObserved.has(win.scope.name)
    ) {
      continue;
    }
    const key = usageWindowMergeKey(win);
    if (!merged.has(key)) order.push(key);
    merged.set(key, {
      ...win,
      ...(win.scope !== undefined ? { scope: { ...win.scope } } : {}),
    });
  }
  const foldedNoticeIds = new Set<string>();
  for (const win of observed) {
    if (foldGroupNoticeOntoNativeWindows(merged, win)) {
      if (win.id !== undefined) foldedNoticeIds.add(win.id);
      continue;
    }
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
    .filter((key) => !foldedNoticeIds.has(key))
    .map((key) => merged.get(key))
    .filter((window): window is MachineAccountUsageWindow => window !== undefined);
}
