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

export interface PresentedDevice {
  ids: string[];
  name: string;
  pairings: number;
  lastSeenAt: number | null;
  current: boolean;
  activeRecently: boolean;
  icon: "monitor" | "laptop" | "smartphone" | "globe";
}

export interface DesktopDevicesPresentation {
  devices: PresentedDevice[];
  webSessions: PresentedDevice[];
}

const ACTIVE_WINDOW_MS = 7 * 24 * 3600 * 1000;
const WEB_SESSION_RE = /\b(browser|chrome|safari|firefox|edge|arc|brave|opera|chromium)\b|网页浏览器/i;
const PHONE_RE = /\b(iphone|ipad|android|pixel|mobile|phone)\b/i;
const LAPTOP_RE = /\b(macbook|laptop|air|notebook)\b/i;

function isWebSessionName(raw: string): boolean {
  return WEB_SESSION_RE.test(raw.trim());
}

function cleanDesktopDeviceName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "未命名设备";
  if (/^browser$/i.test(trimmed)) return "网页浏览器";
  if (/^cairn\s+desktop\s*\(macos\)$/i.test(trimmed)) return "Mac 桌面端";
  if (/^macos$/i.test(trimmed)) return "另一台 Mac";
  if (/^linux\s*·\s*chrome$/i.test(trimmed)) return "Linux Chrome";
  const cleaned = trimmed
    .replace(/\s+Cairn\.app$/i, "")
    .replace(/\.app$/i, "")
    .replace(/\s+Desktop\s*\(macOS\)$/i, "")
    .replace(/\s*\(macOS\)$/i, "")
    .replace(/\s*·\s*/g, " ")
    .trim();
  return cleaned || "未命名设备";
}

function pickDeviceIcon(raw: string, isWeb: boolean): PresentedDevice["icon"] {
  if (isWeb) return "globe";
  if (PHONE_RE.test(raw)) return "smartphone";
  if (LAPTOP_RE.test(raw)) return "laptop";
  return "monitor";
}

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

export function presentDesktopDevices(
  records: readonly PairedDeviceRecord[],
  now: number,
): DesktopDevicesPresentation {
  const deviceMap = new Map<string, PresentedDevice>();
  const webMap = new Map<string, PresentedDevice>();

  for (const rec of records) {
    const raw = rec.name.trim();
    const isWeb = isWebSessionName(raw);
    const name = cleanDesktopDeviceName(raw);
    const target = isWeb ? webMap : deviceMap;
    const seen = rec.lastSeenAt ?? null;
    const existing = target.get(name) ?? {
      ids: [],
      name,
      pairings: 0,
      lastSeenAt: null,
      current: false,
      activeRecently: false,
      icon: pickDeviceIcon(raw, isWeb),
    };
    existing.ids.push(rec.id);
    existing.pairings += 1;
    if (seen !== null && (existing.lastSeenAt === null || seen > existing.lastSeenAt)) {
      existing.lastSeenAt = seen;
    }
    existing.current ||= Boolean(rec.current);
    existing.activeRecently =
      existing.current || (existing.lastSeenAt !== null && now - existing.lastSeenAt < ACTIVE_WINDOW_MS);
    target.set(name, existing);
  }

  const sortFn = (a: PresentedDevice, b: PresentedDevice) =>
    Number(b.current) - Number(a.current) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0);

  return {
    devices: [...deviceMap.values()].sort(sortFn),
    webSessions: [...webMap.values()].sort(sortFn),
  };
}
