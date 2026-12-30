# Account Routing & Quota Playbook

This playbook defines the control-plane architecture, selection policies, boundary invariants, Layer 1 TLA+ specifications, PR split plan, and operator runbook for Cairn's multi-account subscription routing and quota refresh system (`#7674`).

## 1. Control-Plane Session Routing Architecture

Cairn routes subscription accounts in the control plane (`apps/server`) rather than running a local HTTP reverse proxy in front of vendor APIs:

- **Control-plane ownership**: `apps/server` maintains pool order, SWRR weights, live in-flight session counts, `(vendor, normalizedIdentity, quotaGroup)` cooldowns, circuit breakers, and SQLite usage attribution.
- **Isolated runner credential stores**: `apps/daemon` stores each subscription account in its own isolated home (`~/.cairn/accounts/<vendor>/<accountId>`) and executes turns through `@cairn/oar-runtime`. Closed-source OAuth subscription CLIs remain supported natively without custom base URLs or reverse-proxy MITM risks.
- **Strict non-subscription fence**: Automatic rotation, weighted distribution, and failover apply **only** to subscription accounts. Pool rotation never spills into metered/PAYG API keys.

```mermaid
flowchart LR
  Req["Turn / Task Dispatch"] --> Fence["Subscription-Only Fence (never spills to PAYG API keys)"]
  Fence --> Sticky{"Hot session & usable?"}
  Sticky -->|"Yes (StaysWhileUsable)"| Keep["Keep Bound Account (preserve Prompt Cache)"]
  Sticky -->|"Cold start or handoff reopen"| Select["Opening Selection (order or SWRR weight + in-flight penalty)"]
  Select --> Reserve{"Worker & >=85% reserve?"}
  Reserve -->|"Healthy spare exists"| Yield["Yield to Non-Reserved Account"]
  Reserve -->|"Coordinator or no spare"| Bind["Bind Account on Isolated Runner Home"]
  Bind -->|"429 / Quota Exhausted"| Failover["Anti-Thrash Failover (triedAccountIds, cap=2, 30s breaker)"]
  Failover -->|"Spare available"| Handoff["Switch + Post-429 Summary on nextAccount / Compaction Model"]
  Failover -->|"All blocked"| Park["Park in building (quota-wait.ts + 5h SQL recap)"]
```

## 2. Selection Policy (`order` vs SWRR `weight`) & Stickiness

- **Stickiness (`StaysWhileUsable`)**: Once a session is bound to an account, it stays on that account while usable to preserve vendor Prompt Cache locality and avoid cold-start token inflation.
- **When opening selection runs**:
  - Cold start of a new Coordinator or Worker session.
  - Cache-cleared Coordinator `handoff` compaction reopens (unless the conversation is manually pinned).
- **Two pool modes**:
  - `order` (default sequential drain): Drains accounts strictly in configured priority order (`activeAccountId` first, then circular priority fallback). Keeps standby rolling-window clocks untouched until needed.
  - `weight` (Smooth Weighted Round-Robin, SWRR): Distributes new session openings proportionally to configured account weights while subtracting a live **in-flight session penalty** so simultaneous bursts do not herd onto one account.
- **Default-on automatic switching**: `automaticAccountSwitching` defaults to enabled for subscription pools. The top-bar `TaskAccountPopover` is retired; timeline visibility stays in `AccountSwitchedDivider` and `TaskLimitNotice`.

## 3. Ten-Item Boundary Matrix

| # | Boundary | Contract |
|---|---|---|
| 1 | Coordinator `native` vs `handoff` compaction | Reroute to a healthier usable account on cache-cleared `handoff` compaction when the bound account is stressed (at/above reserve or blocked), **unless** the conversation is manually pinned. Never override manual pin. |
| 2 | Post-429 summary & Worker handoff | Run post-429 summary strictly on `nextAccount` or a lightweight `compaction` model—never on the exhausted account. Unify Worker 429 rotation onto `handoffOarSession` (including `git diff --stat`) and retire `buildAccountSwitchContinuationPrompt`. |
| 3 | Burst concurrency anti-herd | Opening selection combines SWRR `weight` with a live in-flight session penalty so parallel dispatches spread cleanly across healthy accounts. |
| 4 | Cross-machine shared external identity cooldown | Key cooldowns by `(vendor, normalizedIdentity, quotaGroup)` in the control plane so exhaustion reported by one runner immediately blocks sibling runners sharing that external identity, and renewal on any runner clears the hold globally. Live cross-machine mid-flight migration (`#6144`) remains out of scope. |
| 5 | `warm_idle` sibling sessions | Never eagerly restart `warm_idle` sibling sessions when the active account switches; mark them to switch lazily on the next owner message. |
| 6 | Coordinator headroom reserve | Workers soft-yield at `85%` utilization when a non-reserved usable spare exists, reserving the remaining headroom for interactive Coordinator turns. |
| 7 | Anti-thrashing | Track `triedAccountIds` per turn, enforce `MAX_ACCOUNT_SWITCHES_PER_TURN = 2`, and trip a 30-second vendor circuit breaker when repeated switches fail. |
| 8 | Strict `(vendor, quotaGroup)` isolation | Blocking or cooling down one quota group on a half-exhausted account must never block unrelated quota groups on the same account. |
| 9 | CAS re-validation on pause/remove/manual races | Re-validate account eligibility atomically before binding or switching so a paused, removed, or superseded account is never selected. |
| 10 | Usage attribution & 5h recap | Attribute every turn/minute strictly to its executing `accountId` and scope exhaustion 5-hour SQL recaps to `fromAccountId`. |

## 4. Quota Refresh & 3-State UI Contract

- **Paseo-aligned Antigravity manual mode + passive stream observation**: Antigravity keeps `refresh: "manual"` with zero background HTTP polling against Google endpoints, while passively observing live OAR turn streams (`session.rawEvents()`) alongside Claude and Codex to update cached per-model-group quota snapshots (`remainingFraction`, `resetsAt`, and quota exhaustion notices) in real time without dirtying the prober or clobbering newer observations.
- **Per-account force refresh**: Manual refresh bypasses TTL, backoff, and `manual` mode, deduplicates per-account while a probe is already in flight (single-flight), and preserves previously cached usage on both 429 and generic probe failures while surfacing the error state.
- **Shared 3-state UI primitive**: `apps/nsh/src/ui/` exposes `useFallibleAction` / `InlineActionFeedback`, and `apps/nsh/src/components/AccountParts.tsx` provides `AccountQuotaMetaRow` wired identically in `ModelsSection.tsx` and `Sidebar.tsx` so loading, failure, and retry states stay consistent across surfaces.

## 5. Layer 1 TLA+ Blueprint

All routing and quota-refresh concurrency invariants are model-checked with TLC (`node scripts/gates/tla-tlc-check.mjs`) before runtime code lands:

| Spec (`docs/tla/runtime/`) | Invariants | Negative Controls (`Mut`) |
|---|---|---|
| `AccountPoolRotation.tla` | `InvSummaryNeverOnExhausted`, `InvNoEagerWarmIdleRestart`, `InvNoPingPong`, `InvQuotaGroupIsolated`, `InvCoordinatorReserveRespected`, `InvCompactionRespectsPin`, `InvNeverSwitchToPaused` | `summarizeOnExhausted`, `eagerRestartWarmIdle`, `allowPingPong`, `groupHoldLeaksWide`, `ignoreCoordinatorReserve`, `compactionOverridesPin`, `switchToPaused` |
| `CrossMachineIdentityCooldown.tla` | `InvCrossMachineCooldownShared`, `InvCooldownScopedToIdentityAndGroup`, `InvRenewalClearsGlobally` | `machineLocalCooldownOnly`, `vendorWideLeak`, `staleHoldNeverClears` |
| `PassiveQuotaRefresh.tla` | `InvObserveNeverDirtiesProber`, `InvObservePreservesScopedWindows`, `InvAutoRespectsBackoff`, `InvAutoSkipsManualMode`, `InvSingleFlightProbe`, `InvBackoffRetainsUsage`, `InvFailureRetainsUsage`, `InvStaleProbeNeverClobbersObserved` | `observeMarksDirty`, `observeDropsScoped`, `autoIgnoresBackoff`, `autoProbesManualMode`, `allowConcurrentProbes`, `backoffClearsUsage`, `failureClearsUsage`, `staleProbeClobbersObserved` |

## 6. Execution & PR Split Plan

| Order | Issue | Scope | Dependency |
|---|---|---|---|
| 1 | `#7675` | Account routing playbook, architecture sync, `AGENTS.md` / `docs/README.md` links, Layer 1 TLA+ specs | None |
| 2 | `#7676` | Weighted SWRR routing, 85% Coordinator reserve, anti-thrashing & 30s vendor circuit breaker | `#7675` |
| 3a | `#7677` | Cross-machine shared identity cooldown & runner-account co-scoring | `#7676` |
| 3b | `#7678` | Coordinator compaction rerouting, post-429 new-account summary, unified worker handoff & lazy `warm_idle` siblings | `#7676` |
| 4 | `#7679` | Paseo-aligned Antigravity manual mode & per-account refresh endpoint with single-flight dedup | `#7675` |
| 5 | `#7680` | Shared 3-state UI primitive, dual-source quota refresh UI, default-on auto-switch & remove top-bar `TaskAccountPopover` | `#7679` |

**Phase 2 (Deferred / Non-Goal)**: Cross-vendor logical model pools / routing groups (for example, failing a `sonnet` request from an exhausted `antigravity` pool over to `claude`, or `gpt` over to `codex`).

## 7. Operator Runbook

- **Verify TLA+ specs locally**:
  - `node --test scripts/gates/tla-inventory-gate.test.mjs scripts/gates/tla-tlc-check.test.mjs`
  - `node scripts/gates/tla-tlc-check.mjs`
- **Choosing `order` vs `weight`**:
  - Use `order` for small pools where preserving untouched standby rolling-window clocks matters most.
  - Use `weight` when running parallel worker bursts across multiple equal or tiered subscriptions to prevent single-account saturation.
- **Diagnosing unexpected parking or failover**:
  1. Inspect runner account status and `(vendor, normalizedIdentity, quotaGroup)` cooldowns; verify whether a sibling runner sharing the same external identity reported exhaustion.
  2. Check whether the 30-second vendor circuit breaker tripped after `MAX_ACCOUNT_SWITCHES_PER_TURN = 2` switches.
  3. Confirm paused accounts and non-subscription API keys are intentionally excluded from automatic rotation.
  4. For Antigravity accounts (`refresh: "manual"`), trigger a per-account manual refresh from Settings or Sidebar; failed probes retain the last cached quota snapshot and display an inline retry action.
