import type { GithubConnectionStatus } from "../../../../../packages/shared/src/protocol/github";
import { t } from "../../i18n";
import { settingsCache } from "./state";

export function githubConnectionStatus(): GithubConnectionStatus | null {
  const data = settingsCache().apps?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const raw = (data as { githubConnection?: unknown }).githubConnection;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.connected !== "boolean") return null;
  const missingPermissions = Array.isArray(obj.missingPermissions)
    ? obj.missingPermissions.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : undefined;
  const updatePermissionsUrl =
    typeof obj.updatePermissionsUrl === "string" && obj.updatePermissionsUrl.startsWith("https://github.com/")
      ? obj.updatePermissionsUrl
      : undefined;
  return {
    connected: obj.connected,
    ...(typeof obj.login === "string" ? { login: obj.login } : {}),
    ...(typeof obj.scope === "string" ? { scope: obj.scope } : {}),
    ...(typeof obj.disconnectReason === "string" ? { disconnectReason: obj.disconnectReason } : {}),
    ...(missingPermissions && missingPermissions.length > 0 ? { missingPermissions } : {}),
    ...(updatePermissionsUrl !== undefined ? { updatePermissionsUrl } : {}),
  };
}

export interface ConnectedAppMachineAvailability {
  available: boolean;
  reason?: string | null;
  checkedAt?: number | null;
}

export interface ConnectedApp {
  id: string;
  catalogId?: string;
  slug: string;
  title: string;
  transport: string;
  status: string;
  url?: string | null;
  toolCount?: number | null;
  tools?: readonly string[];
  statusReason?: string | null;
  checkedAt?: number | null;
  authKind?: string | null;
  account?: string | null;
  command?: string | null;
  args?: readonly string[] | null;
  headerNames?: readonly string[];
  options?: Readonly<Record<string, string>> | null;
  machineAvailability?: Readonly<Record<string, ConnectedAppMachineAvailability>>;
}

function parseTools(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      names.push(item.trim());
    } else if (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string") {
      const name = (item as { name: string }).name.trim();
      if (name) names.push(name);
    }
  }
  return names;
}

function parseStringRecord(raw: unknown): Readonly<Record<string, string>> | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>).filter(([, v]) => typeof v === "string") as [
    string,
    string,
  ][];
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

function parseMachineAvailability(
  raw: unknown,
): Readonly<Record<string, ConnectedAppMachineAvailability>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, ConnectedAppMachineAvailability> = {};
  for (const [machineId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    out[machineId] = {
      available: obj.available === true,
      reason: typeof obj.reason === "string" ? obj.reason : null,
      checkedAt: typeof obj.checkedAt === "number" ? obj.checkedAt : null,
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function connectedApps(): ConnectedApp[] {
  const data = settingsCache().apps?.data;
  const list = Array.isArray(data) ? data : ((data as { connectors?: unknown[] } | undefined)?.connectors ?? []);
  return list.map((item, i) => {
    const r = item as Record<string, unknown>;
    const tools = parseTools(r.tools);
    const toolCount =
      typeof r.toolCount === "number"
        ? r.toolCount
        : tools !== undefined
          ? tools.length
          : null;
    return {
      id: String(r.id ?? i),
      catalogId: typeof r.catalogId === "string" ? r.catalogId : undefined,
      slug: String(r.slug ?? r.label ?? "mcp").toLowerCase(),
      title: String(r.label ?? r.slug ?? "MCP"),
      transport: String(r.transport ?? "mcp"),
      status: String(r.status ?? ""),
      url: typeof r.url === "string" ? r.url : null,
      toolCount,
      ...(tools !== undefined ? { tools } : {}),
      statusReason: typeof r.statusReason === "string" ? r.statusReason : null,
      checkedAt: typeof r.checkedAt === "number" ? r.checkedAt : null,
      authKind: typeof r.authKind === "string" ? r.authKind : null,
      account: typeof r.account === "string" ? r.account : null,
      command: typeof r.command === "string" ? r.command : null,
      args: Array.isArray(r.args) ? r.args.filter((a): a is string => typeof a === "string") : null,
      headerNames: Array.isArray(r.headerNames)
        ? r.headerNames.filter((h): h is string => typeof h === "string")
        : [],
      options: parseStringRecord(r.options) ?? null,
      machineAvailability: parseMachineAvailability(r.machineAvailability),
    };
  });
}

export const appNeedsLogin = (app: ConnectedApp) => app.status === "needs_auth" || app.status === "revoked";

export const appTrouble = (app: ConnectedApp) =>
  appNeedsLogin(app) ? t("apps.needsRelogin") : app.status === "error" ? t("apps.connectError") : undefined;
