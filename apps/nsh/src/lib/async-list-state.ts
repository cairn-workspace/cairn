import type { LocalRunnerState } from "../api/this-computer";

export type CollectionState = "loading" | "empty" | "ready";

export type ConnectionPhase = "idle" | "loading" | "connected" | "error";

export function resolveCollectionState(opts: {
  loaded: boolean;
  loading?: boolean;
  count: number;
}): CollectionState {
  if (opts.count > 0) return "ready";
  if (!opts.loaded || opts.loading) return "loading";
  return "empty";
}

export function isBootstrapPending(connectionState: ConnectionPhase, hasBootstrap: boolean): boolean {
  return !hasBootstrap && connectionState !== "error";
}

export function resolveMachineCollectionState(opts: {
  connectionState: ConnectionPhase;
  hasBootstrap: boolean;
  localBridgeActive: boolean;
  localRunnerState: LocalRunnerState | null;
  count: number;
}): CollectionState {
  if (opts.count > 0) return "ready";
  if (isBootstrapPending(opts.connectionState, opts.hasBootstrap)) return "loading";
  if (
    opts.localBridgeActive &&
    (opts.localRunnerState === null || opts.localRunnerState === "starting" || opts.localRunnerState === "on")
  ) {
    return "loading";
  }
  return "empty";
}

export function hasMachineAccountsSnapshot(accounts: Record<string, unknown> | null | undefined): boolean {
  return Boolean(accounts && Object.keys(accounts).length > 0);
}

export function resolveSubscriptionAccountsState(opts: {
  machineState: CollectionState;
  activeMachine: { capabilities?: { accounts?: Record<string, unknown> | null } | null } | null;
}): CollectionState {
  if (opts.machineState !== "ready") return opts.machineState;
  if (opts.activeMachine && !hasMachineAccountsSnapshot(opts.activeMachine.capabilities?.accounts)) {
    return "loading";
  }
  return "ready";
}

export function resolveModelsCollectionState(opts: {
  connectionState: ConnectionPhase;
  hasBootstrap: boolean;
  localBridgeActive: boolean;
  localRunnerState: LocalRunnerState | null;
  machines: readonly {
    online?: boolean | null;
    capabilities?: { accounts?: Record<string, unknown> | null } | null;
  }[];
  sourcesCount: number;
}): CollectionState {
  if (opts.sourcesCount > 0) return "ready";
  if (isBootstrapPending(opts.connectionState, opts.hasBootstrap)) return "loading";
  const machineState = resolveMachineCollectionState({
    connectionState: opts.connectionState,
    hasBootstrap: opts.hasBootstrap,
    localBridgeActive: opts.localBridgeActive,
    localRunnerState: opts.localRunnerState,
    count: opts.machines.length,
  });
  if (machineState === "loading") return "loading";
  if (
    opts.machines.some(
      (m) =>
        Boolean(m.online) &&
        ((opts.localRunnerState === "starting" && !hasMachineAccountsSnapshot(m.capabilities?.accounts)) ||
          (m.capabilities !== undefined && m.capabilities !== null && !hasMachineAccountsSnapshot(m.capabilities.accounts))),
    )
  ) {
    return "loading";
  }
  return "empty";
}
