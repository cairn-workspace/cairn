import type { RemoteRoute, TailscaleAccess } from "../../../../packages/shared/src/remote-access";

export type RunnerInstallOriginSource = "tailscale" | "tailnet" | "lan" | "host";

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

export function resolveRunnerInstallOrigin(input: {
  hostUrl?: string | null;
  tailscale?: Pick<TailscaleAccess, "state" | "url"> | null;
  routes?: readonly Pick<RemoteRoute, "kind" | "url">[] | null;
}): RunnerInstallOrigin {
  if (input.tailscale?.state === "ready" && input.tailscale.url && !isLoopbackOrigin(input.tailscale.url)) {
    const origin = normalizeOrigin(input.tailscale.url);
    if (origin) return { origin, source: "tailscale", loopbackOnly: false };
  }

  const usable = (input.routes ?? [])
    .filter((r) => !isLoopbackOrigin(r.url))
    .map((r) => {
      const origin = normalizeOrigin(r.url);
      return origin ? { kind: r.kind, origin, isHttps: origin.startsWith("https://") } : null;
    })
    .filter((r): r is { kind: "lan" | "tailnet"; origin: string; isHttps: boolean } => r !== null);

  const pick = (isHttps: boolean, kind: "tailnet" | "lan") =>
    usable.find((r) => r.isHttps === isHttps && r.kind === kind);

  const best = pick(true, "tailnet") ?? pick(true, "lan") ?? pick(false, "tailnet") ?? pick(false, "lan");
  if (best) return { origin: best.origin, source: best.kind, loopbackOnly: false };

  if (input.hostUrl && !isLoopbackOrigin(input.hostUrl)) {
    const origin = normalizeOrigin(input.hostUrl);
    if (origin) return { origin, source: "host", loopbackOnly: false };
  }

  return { origin: null, source: null, loopbackOnly: true };
}
