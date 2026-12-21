export interface PairedDeviceRecord {
  id: string;
  name: string;
  createdAt?: number | null;
  lastSeenAt?: number | null;
  current?: boolean;
}

export interface PairedDeviceGroup {
  name: string;
  pairings: number;
  lastSeenAt: number | null;
  current: boolean;
  activeRecently: boolean;
}

const ACTIVE_WINDOW_MS = 7 * 24 * 3600 * 1000;

export function groupPairedDevices(devices: readonly PairedDeviceRecord[], now: number): PairedDeviceGroup[] {
  const byName = new Map<string, PairedDeviceGroup>();
  for (const d of devices) {
    const name = d.name.trim() || "未命名设备";
    const seen = d.lastSeenAt ?? null;
    const g = byName.get(name) ?? { name, pairings: 0, lastSeenAt: null, current: false, activeRecently: false };
    g.pairings += 1;
    if (seen !== null && (g.lastSeenAt === null || seen > g.lastSeenAt)) g.lastSeenAt = seen;
    g.current ||= Boolean(d.current);
    g.activeRecently = g.current || (g.lastSeenAt !== null && now - g.lastSeenAt < ACTIVE_WINDOW_MS);
    byName.set(name, g);
  }
  return [...byName.values()].sort(
    (a, b) => Number(b.current) - Number(a.current) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0),
  );
}
