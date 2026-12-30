import type { RemoteRoute, TailscaleAccess } from "../../../../packages/shared/src/tools/remote-access";
import { t } from "../i18n";

export type RunnerInstallOriginSource = "host" | "tailscale" | "tailnet" | "lan";

export interface RunnerInstallCandidate {
  origin: string;
  source: RunnerInstallOriginSource;
  label: string;
}

export type RunnerInstallOrigin =
  | { origin: string; source: RunnerInstallOriginSource; loopbackOnly: false }
  | { origin: null; source: null; loopbackOnly: true };

const LOOPBACK_IPV4 = /^127(?:\.\d{1,3}){3}$/;

export function isLoopbackOrigin(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || !rawUrl.trim()) return true;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  const host = parsed.hostname.toLowerCase();
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "0.0.0.0" || host === "::" || host === "[::]" || host === "::1" || host === "[::1]") return true;
  if (LOOPBACK_IPV4.test(host)) return true;
  return false;
}

function normalizeOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function collectRunnerInstallOrigins(input: {
  hostUrl?: string | null;
  tailscale?: Pick<TailscaleAccess, "state" | "url"> | null;
  routes?: readonly Pick<RemoteRoute, "kind" | "url">[] | null;
}): RunnerInstallCandidate[] {
  const out: RunnerInstallCandidate[] = [];
  const seen = new Set<string>();
  const push = (rawUrl: string | null | undefined, source: RunnerInstallOriginSource, label: string) => {
    if (!rawUrl || isLoopbackOrigin(rawUrl)) return;
    const origin = normalizeOrigin(rawUrl);
    if (!origin || seen.has(origin)) return;
    seen.add(origin);
    out.push({ origin, source, label });
  };

  push(input.hostUrl, "host", t("remoteUrl.host"));

  if (input.tailscale?.state === "ready") {
    push(input.tailscale.url, "tailscale", t("remoteUrl.tailscale"));
  }

  const usableRoutes = (input.routes ?? [])
    .filter((r) => !isLoopbackOrigin(r.url))
    .map((r) => {
      const origin = normalizeOrigin(r.url);
      return origin ? { kind: r.kind, origin, isHttps: origin.startsWith("https://") } : null;
    })
    .filter((r): r is { kind: "lan" | "tailnet"; origin: string; isHttps: boolean } => r !== null);

  for (const r of usableRoutes.filter((x) => x.isHttps && x.kind === "tailnet")) {
    push(r.origin, "tailnet", t("remoteUrl.tailnetHttps"));
  }
  for (const r of usableRoutes.filter((x) => x.isHttps && x.kind === "lan")) {
    push(r.origin, "lan", t("remoteUrl.lanHttps"));
  }
  for (const r of usableRoutes.filter((x) => !x.isHttps && x.kind === "tailnet")) {
    push(r.origin, "tailnet", t("remoteUrl.tailnet"));
  }
  for (const r of usableRoutes.filter((x) => !x.isHttps && x.kind === "lan")) {
    push(r.origin, "lan", t("remoteUrl.lan"));
  }

  return out;
}

export function resolveRunnerInstallOrigin(input: {
  hostUrl?: string | null;
  tailscale?: Pick<TailscaleAccess, "state" | "url"> | null;
  routes?: readonly Pick<RemoteRoute, "kind" | "url">[] | null;
}): RunnerInstallOrigin {
  const first = collectRunnerInstallOrigins(input)[0];
  if (first) return { origin: first.origin, source: first.source, loopbackOnly: false };
  return { origin: null, source: null, loopbackOnly: true };
}

export function collectPairingOrigins(input: {
  serverUrl?: string | null;
  routes?: readonly Pick<RemoteRoute, "kind" | "url">[] | null;
  hostUrl?: string | null;
}): RunnerInstallCandidate[] {
  const fromRoutes = collectRunnerInstallOrigins({
    hostUrl: input.hostUrl,
    routes: input.routes,
  });
  const preferred = input.serverUrl && !isLoopbackOrigin(input.serverUrl) ? normalizeOrigin(input.serverUrl) : null;
  if (!preferred) return fromRoutes;
  const existingIdx = fromRoutes.findIndex((item) => item.origin === preferred);
  if (existingIdx === 0) return fromRoutes;
  if (existingIdx > 0) {
    const picked = fromRoutes[existingIdx]!;
    return [picked, ...fromRoutes.slice(0, existingIdx), ...fromRoutes.slice(existingIdx + 1)];
  }
  return [{ origin: preferred, source: "host", label: t("remoteUrl.host") }, ...fromRoutes];
}
