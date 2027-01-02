import { RequestError } from "./request-error";

export type ComputerConnectSource = "user" | "reconnect" | "mount" | "deactivate";

export interface ComputerControlLeaseLike {
  readonly leaseId: string | null;
}

export interface ComputerControlTransitionPlan {
  readonly ignore: boolean;
  readonly releaseBeforeConnect: string | null;
  readonly reuseLeaseId: string | null;
  readonly acquireNewLease: boolean;
}

export function isLeaseRequiredError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  const lower = message.toLowerCase();
  if (
    lower.includes("a live control lease is required") ||
    lower.includes("control lease expired or lost")
  ) {
    return true;
  }
  return err instanceof RequestError && err.status === 409 && lower.includes("lease");
}

const GOOGLE_SEARCH_ORIGIN = "https://www.google.com/search";
const DISALLOWED_SCHEMES = /^(javascript|vbscript|data|blob|file|ftp|mailto|about|chrome):/i;
const EXPLICIT_HTTP_SCHEME = /^https?:\/\//i;
const EXPLICIT_OTHER_SCHEME = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//;
const IPV4_AUTHORITY = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d{1,5}))?(?:[/?#].*)?$/;
const IPV6_AUTHORITY = /^\[[0-9a-fA-F:]+\](?::(\d{1,5}))?(?:[/?#].*)?$/;
const LOCALHOST_AUTHORITY = /^localhost(?::(\d{1,5}))?(?:[/?#].*)?$/i;
const HOST_PORT_AUTHORITY = /^([a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?):(\d{1,5})(?:[/?#].*)?$/;

function isValidPort(port: string | undefined): boolean {
  if (!port) return true;
  const n = Number(port);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function isValidIpv4Authority(input: string): boolean {
  const m = IPV4_AUTHORITY.exec(input);
  if (!m) return false;
  for (let i = 1; i <= 4; i += 1) {
    const oct = m[i]!;
    const n = Number(oct);
    if (!Number.isInteger(n) || n < 0 || n > 255 || String(n) !== oct) return false;
  }
  return isValidPort(m[5]);
}

function isValidDomainAuthority(input: string): boolean {
  const authority = input.split(/[/?#]/, 1)[0] ?? "";
  if (!authority || authority.includes("@")) return false;
  const portMatch = /:(\d{1,5})$/.exec(authority);
  if (portMatch && !isValidPort(portMatch[1])) return false;
  const host = portMatch ? authority.slice(0, -portMatch[0].length) : authority;
  if (!host || !host.includes(".") || host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
    return false;
  }
  if (host.includes(":")) return false;
  const labels = host.split(".");
  for (const label of labels) {
    if (!label || label.length > 63 || label.startsWith("-") || label.endsWith("-")) return false;
    if (!/^[\p{L}\p{N}-]+$/u.test(label)) return false;
  }
  const tld = labels[labels.length - 1]!;
  return /^[a-zA-Z]{2,63}$/.test(tld) || /^xn--[a-zA-Z0-9-]{2,59}$/i.test(tld) || /^\p{L}{2,63}$/u.test(tld);
}

function buildGoogleSearchUrl(query: string): string {
  const searchUrl = new URL(GOOGLE_SEARCH_ORIGIN);
  searchUrl.searchParams.set("q", query);
  return searchUrl.href;
}

function parseHttpUrl(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function normalizeBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (EXPLICIT_HTTP_SCHEME.test(trimmed)) {
    if (/\s/.test(trimmed)) return buildGoogleSearchUrl(trimmed);
    return parseHttpUrl(trimmed);
  }
  if (EXPLICIT_OTHER_SCHEME.test(trimmed) || DISALLOWED_SCHEMES.test(trimmed)) {
    return null;
  }
  if (/\s/.test(trimmed)) {
    return buildGoogleSearchUrl(trimmed);
  }

  if (isValidIpv4Authority(trimmed)) {
    return parseHttpUrl(`http://${trimmed}`);
  }
  const ipv6Match = IPV6_AUTHORITY.exec(trimmed);
  if (ipv6Match && isValidPort(ipv6Match[1])) {
    return parseHttpUrl(`http://${trimmed}`);
  }
  const localMatch = LOCALHOST_AUTHORITY.exec(trimmed);
  if (localMatch && isValidPort(localMatch[1])) {
    return parseHttpUrl(`http://${trimmed}`);
  }
  const hostPortMatch = HOST_PORT_AUTHORITY.exec(trimmed);
  if (hostPortMatch && /[a-zA-Z]/.test(hostPortMatch[1]!) && isValidPort(hostPortMatch[2])) {
    return parseHttpUrl(`http://${trimmed}`);
  }
  if (isValidDomainAuthority(trimmed)) {
    return parseHttpUrl(`https://${trimmed}`);
  }

  return buildGoogleSearchUrl(trimmed);
}

export function isBlankBrowserUrl(url: string | null | undefined): boolean {
  const trimmed = (url ?? "").trim().toLowerCase();
  if (!trimmed) return true;
  return (
    trimmed === "about:blank" ||
    trimmed === "chrome://newtab" ||
    trimmed === "chrome://newtab/" ||
    trimmed === "chrome://new-tab-page" ||
    trimmed === "chrome://new-tab-page/"
  );
}

export interface BrowserTabItem {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
}

export function browserTabTitle(
  input: { readonly title?: string | null; readonly label?: string | null; readonly url?: string | null },
  fallback: string,
): string {
  const title = (input.title ?? "").trim();
  if (title) return title;
  const label = (input.label ?? "").trim();
  if (label) return label;
  const url = (input.url ?? "").trim();
  if (url && !isBlankBrowserUrl(url)) {
    try {
      const parsed = new URL(url);
      if (parsed.hostname) return parsed.hostname;
    } catch {
      return url;
    }
  }
  return fallback;
}

export function normalizeBrowserTabs(raw: unknown, untitledFallback: string): BrowserTabItem[] {
  if (!Array.isArray(raw)) return [];
  const items: BrowserTabItem[] = [];
  const seen = new Set<string>();
  let hasActive = false;
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const rawId =
      typeof obj.tabId === "string" && obj.tabId.trim()
        ? obj.tabId.trim()
        : typeof obj.id === "string" && obj.id.trim()
          ? obj.id.trim()
          : typeof obj.targetId === "string" && obj.targetId.trim()
            ? obj.targetId.trim()
            : `t${i + 1}`;
    if (seen.has(rawId)) continue;
    seen.add(rawId);
    const url = typeof obj.url === "string" ? obj.url.trim() : "";
    const active = obj.active === true && !hasActive;
    if (active) hasActive = true;
    items.push({
      id: rawId,
      url,
      title: browserTabTitle(
        {
          title: typeof obj.title === "string" ? obj.title : null,
          label: typeof obj.label === "string" ? obj.label : null,
          url,
        },
        untitledFallback,
      ),
      active,
    });
  }
  if (items.length > 0 && !hasActive) {
    items[0] = { ...items[0]!, active: true };
  }
  return items;
}

/**
 * Pure coordination rules shared by `connectComputer` and deterministic interleaving tests.
 * Prevents background reconnects from preempting deliberate user hand-back or takeover calls,
 * clears stale leases immediately before release, and marks superseded vs disconnected transitions.
 */
export function createComputerControlCoordinator() {
  const generations = new Map<string, number>();
  const disconnectedAt = new Map<string, number>();
  const activeTransitions = new Map<string, number>();
  const activeForeground = new Map<string, number>();

  const nextGeneration = (computerId: string): number => {
    const next = (generations.get(computerId) ?? 0) + 1;
    generations.set(computerId, next);
    return next;
  };

  return {
    shouldIgnore(computerId: string, source: ComputerConnectSource): boolean {
      if (source !== "reconnect") return false;
      return (activeForeground.get(computerId) ?? 0) > 0;
    },

    begin(computerId: string, source: ComputerConnectSource): number {
      const gen = nextGeneration(computerId);
      activeTransitions.set(computerId, (activeTransitions.get(computerId) ?? 0) + 1);
      if (source !== "reconnect") {
        activeForeground.set(computerId, (activeForeground.get(computerId) ?? 0) + 1);
      }
      return gen;
    },

    end(computerId: string, source: ComputerConnectSource): void {
      const nextAll = Math.max(0, (activeTransitions.get(computerId) ?? 1) - 1);
      if (nextAll === 0) activeTransitions.delete(computerId);
      else activeTransitions.set(computerId, nextAll);
      if (source !== "reconnect") {
        const nextFg = Math.max(0, (activeForeground.get(computerId) ?? 1) - 1);
        if (nextFg === 0) activeForeground.delete(computerId);
        else activeForeground.set(computerId, nextFg);
      }
    },

    isTransitioning(computerId: string): boolean {
      return (activeTransitions.get(computerId) ?? 0) > 0;
    },

    isCurrent(computerId: string, generation: number): boolean {
      return generations.get(computerId) === generation;
    },

    wasDisconnected(computerId: string, generation: number): boolean {
      return (disconnectedAt.get(computerId) ?? -1) > generation;
    },

    markDisconnected(computerId: string): number {
      const gen = nextGeneration(computerId);
      disconnectedAt.set(computerId, gen);
      return gen;
    },

    plan(heldLeaseId: string | null, control: boolean): ComputerControlTransitionPlan {
      if (!control) {
        return {
          ignore: false,
          releaseBeforeConnect: heldLeaseId,
          reuseLeaseId: null,
          acquireNewLease: false,
        };
      }
      return {
        ignore: false,
        releaseBeforeConnect: null,
        reuseLeaseId: heldLeaseId,
        acquireNewLease: heldLeaseId === null,
      };
    },
  };
}
