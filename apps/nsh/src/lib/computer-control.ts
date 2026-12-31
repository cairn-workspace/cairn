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

export function normalizeBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const isLocalHostPort =
    /^(localhost|127\.0\.0\.1|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:[/?#]|$)/i.test(trimmed);
  const hasExplicitScheme = !isLocalHostPort && /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed);
  const candidate = hasExplicitScheme
    ? trimmed
    : isLocalHostPort
      ? `http://${trimmed}`
      : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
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
