import { t } from "../../i18n";
import type { WorkStep } from "../../lib/work-trace";
import { settingsCache } from "./state";

export interface ConnectedApp {
  id: string;
  catalogId?: string;
  slug: string;
  title: string;
  transport: string;
  status: string;
  toolTitles: Record<string, string>;
}

export function connectedApps(): ConnectedApp[] {
  const data = settingsCache().apps?.data;
  const list = Array.isArray(data) ? data : ((data as { connectors?: unknown[] } | undefined)?.connectors ?? []);
  return list.map((item, i) => {
    const r = item as Record<string, unknown>;
    return {
      id: String(r.id ?? i),
      catalogId: typeof r.catalogId === "string" ? r.catalogId : undefined,
      slug: String(r.slug ?? r.label ?? "mcp").toLowerCase(),
      title: String(r.label ?? r.slug ?? "MCP"),
      transport: String(r.transport ?? "mcp"),
      status: String(r.status ?? ""),
      toolTitles: (r.toolTitles ?? {}) as Record<string, string>,
    };
  });
}

export function withAppToolTitle(step: WorkStep): WorkStep {
  const called = step.appTool;
  if (!called) return step;
  const titles = connectedApps().find((app) => app.slug === called.app.toLowerCase())?.toolTitles ?? {};
  return Object.hasOwn(titles, called.name) ? { ...step, command: titles[called.name] } : step;
}

export const appNeedsLogin = (app: ConnectedApp) => app.status === "needs_auth" || app.status === "revoked";

export const appTrouble = (app: ConnectedApp) =>
  appNeedsLogin(app) ? t("apps.needsRelogin") : app.status === "error" ? t("apps.connectError") : undefined;
