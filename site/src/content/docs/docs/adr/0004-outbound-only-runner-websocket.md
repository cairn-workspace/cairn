---
title: "ADR-0004: Outbound-Only Runner WebSocket Protocol"
description: "Users run Cairn Runners on laptops behind NAT, home Mac minis, and locked-down VPS hosts. Requiring the control plane to dial inbound SSH or HTTP ports on ev..."
---

- **Status**: Accepted
- **Date**: 2026-12-23
- **Related**: [04. Daemon Runners & Worktree Workspaces](/docs/architecture/04-daemon-runners-and-workspaces/)

## Context

Users run Cairn Runners on laptops behind NAT, home Mac minis, and locked-down VPS hosts. Requiring the control plane to dial inbound SSH or HTTP ports on every machine fails across residential routers, sleep/wake cycles, and corporate firewalls.

## Decision

All Runners (`apps/daemon/src/machine-client.ts`) initiate authenticated **outbound-only** HTTPS/WSS connections to `apps/server` (`apps/server/src/services/machines/machine-wake-hub.ts`, `apps/server/src/routes/machine-callbacks.ts`).

## Alternatives Considered

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| Outbound-only HTTPS/WSS | Works behind NAT/firewalls; simple revocation; clean offline parking | Requires server reachability from Runner | **Chosen** |
| Server-initiated SSH | Familiar for static Linux fleets | Breaks on laptops/Wi-Fi; requires storing broad SSH private keys on server | Rejected |

## Consequences

- Machines enroll with scoped credentials (`apps/daemon/src/machine-enroll.ts`) and can be revoked instantly via `apps/server/src/services/machines/machine-revoke.ts`.
- Disconnections park running sessions as `parked_offline` and resume in place when presence returns without incrementing `runEpoch`.

## Verification

- `docs/tla/step-claim/StepClaim.tla` verifies single-executor and stop propagation invariants.
- `apps/server/src/routes/machine-auth.ts` enforces credential scoping on every Runner route.
