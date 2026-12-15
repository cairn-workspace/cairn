export const DEFAULT_WARM_DESKTOP_POOL_LIMIT = 3;
export const DEFAULT_SNAPSHOT_CACHE_LIMIT = 8;

const frameSnapshots = new Map<string, string>();

export function getDesktopFrameSnapshot(computerId: string): string | null {
  const existing = frameSnapshots.get(computerId);
  if (existing === undefined) return null;
  frameSnapshots.delete(computerId);
  frameSnapshots.set(computerId, existing);
  return existing;
}

export function saveDesktopFrameSnapshot(
  computerId: string,
  dataUrl: string,
  limit = DEFAULT_SNAPSHOT_CACHE_LIMIT,
): void {
  if (computerId === '' || dataUrl === '') return;
  frameSnapshots.delete(computerId);
  frameSnapshots.set(computerId, dataUrl);
  while (frameSnapshots.size > Math.max(1, limit)) {
    const oldest = frameSnapshots.keys().next().value;
    if (oldest === undefined) break;
    frameSnapshots.delete(oldest);
  }
}

export function touchWarmDesktopPool(
  current: readonly string[],
  activeComputerId: string | null,
  validComputerIds: ReadonlySet<string>,
  limit = DEFAULT_WARM_DESKTOP_POOL_LIMIT,
): string[] {
  const max = Math.max(1, limit);
  const next: string[] = [];
  if (activeComputerId !== null && validComputerIds.has(activeComputerId)) {
    next.push(activeComputerId);
  }
  for (const id of current) {
    if (next.length >= max) break;
    if (id !== activeComputerId && validComputerIds.has(id) && !next.includes(id)) {
      next.push(id);
    }
  }
  return next;
}
