import { t } from "../i18n";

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
}

export interface DesktopDevicesPresentation {
  devices: PresentedDevice[];
  webSessions: PresentedDevice[];
}

const ACTIVE_WINDOW_MS = 7 * 24 * 3600 * 1000;
const WEB_SESSION_RE = /\b(browser|chrome|safari|firefox|edge|arc|brave|opera|chromium)\b|\u7f51\u9875\u6d4f\u89c8\u5668/i;

function isWebSessionName(raw: string): boolean {
  return WEB_SESSION_RE.test(raw.trim());
}

function cleanDesktopDeviceName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return t("paired.unnamedDevice");
  if (/^browser$/i.test(trimmed)) return t("paired.webBrowser");
  if (/^cairn\s+desktop\s*\(macos\)$/i.test(trimmed)) return t("paired.macDesktop");
  if (/^macos$/i.test(trimmed)) return t("paired.anotherMac");
  if (/^linux\s*·\s*chrome$/i.test(trimmed)) return "Linux Chrome";
  const cleaned = trimmed
    .replace(/\s+Cairn\.app$/i, "")
    .replace(/\.app$/i, "")
    .replace(/\s+Desktop\s*\(macOS\)$/i, "")
    .replace(/\s*\(macOS\)$/i, "")
    .replace(/\s*·\s*/g, " ")
    .trim();
  return cleaned || t("paired.unnamedDevice");
}

export function groupPairedDevices(devices: readonly PairedDeviceRecord[], now: number): PairedDeviceGroup[] {
  const byName = new Map<string, PairedDeviceGroup>();
  for (const d of devices) {
    const name = d.name.trim() || t("paired.unnamedDevice");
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
