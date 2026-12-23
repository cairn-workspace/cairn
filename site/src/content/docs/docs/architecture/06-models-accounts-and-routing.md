---
title: "06. Models, Accounts, Quota & Routing"
description: "Cairn never resells model tokens. Operators connect their existing subscriptions (ChatGPT/Codex, Claude Code, etc.) or API keys across multiple machines. The..."
---

Cairn never resells model tokens. Operators connect their existing subscriptions (ChatGPT/Codex, Claude Code, etc.) or API keys across multiple machines. The server combines live Runner capability reports with a single eligibility gate so tasks route only to machines and accounts that can actually run them.

## Routing & Eligibility Pipeline

```mermaid
flowchart LR
  RunnerCap["Runner Capabilities & Accounts"] --> Merge["mergeReportedCapabilities"]
  SubSSOT["Team subscriptionModels"] --> Sources["listVendorModelSources"]
  Merge --> Sources
  Sources --> Gate["runnerAccountEligibility / isRunnerEligibleForDispatch"]
  Gate --> Dispatch["tryWorkerDispatchRunner"]
  Gate --> Catalog["getModelSources / getModelRouting / listLiveModelCatalog"]
  Dispatch -->|"Available"| Run["Start Worker Session"]
  Dispatch -->|"Limited / Exhausted"| Switch["automatic-account-switch.ts"]
  Switch -->|"No alternate account"| Park["quota-wait.ts (park task as building)"]
```

## Single Source of Truth Contracts

| Concern | Canonical Modules | Invariant |
|---|---|---|
| Offered subscription models | `apps/server/src/services/providers/subscription-models.ts`, `provider-model-sources.ts` | Team `subscriptionModels` is the single source of truth for runner-discovered models exposed in routing and pickers |
| Account eligibility gate | `apps/server/src/services/machines/runner-account-eligibility.ts`, `apps/server/src/services/tasks/dispatch-eligibility.ts` | One eligibility predicate governs dispatch, `getModelSources`, `getModelRouting`, and `listLiveModelCatalog` |
| Automatic account switching | `apps/server/src/services/providers/automatic-account-switch.ts`, `automatic-account-switch-eligibility.ts`, `automatic-account-switch-records.ts`, `account-switch-effects.ts` | Switches across eligible accounts on the owning machine when a turn hits a provider limit |
| Limit classification & parking | `apps/server/src/services/providers/quota-classifier.ts`, `quota-wait.ts`, `apps/server/src/services/oar/worker-dispatch-presence-and-quota.ts` | Parked sessions stay visibly `building` rather than failing destructively; live presence heals stale limit rows |
| Routing rules & defaults | `apps/server/src/services/providers/routing-rules.ts`, `routing-defaults.ts`, `model-routing.ts`, `model-fallback.ts`, `model-pick.ts` | Replaces retired legacy Agent routing; binds project/task roles to machines and models |
| Token usage accounting | `apps/server/src/services/providers/token-usage-cost.ts`, `usage-daily.ts`, `outside-usage.ts` | Records token totals and account attribution for daily usage charts and outside CLI tracking |

## Multi-Account Precedence

1. **Per-runner capability accounts** reported directly by the Runner (preserved by `mergeReportedCapabilities`) take precedence over fallback per-machine `provider_credential_state`.
2. **Live healing**: Fresh presence heartbeats and probes clear stale limit state so tasks resume without manual database edits.
3. **Shared dispatch ports**: Coordinator `dispatch_task` shares `quotaWaitDispatchPorts` with `oarWorkerDispatchOf` so both paths make identical routing and waiting decisions.

## Server-Host Accounts

When the server machine also runs local harnesses or signs in through OAuth/device flows, account lifecycle lives in `apps/server/src/services/machines/server-host-accounts.ts` split cleanly across `server-host-accounts-auth.ts`, `server-host-accounts-login.ts`, `server-host-accounts-providers.ts`, `server-host-accounts-store.ts`, and `server-host-accounts-types.ts`.

## Related Decisions

- [02. Coordinator, Tasks & Helper Orchestration](/docs/architecture/02-coordinator-and-tasks/)
- [04. Daemon Runners & Worktree Workspaces](/docs/architecture/04-daemon-runners-and-workspaces/)
- [ADR-0005: @cairn/shared as the Single Source of Truth](/docs/adr/0005-shared-single-source-of-truth/)
