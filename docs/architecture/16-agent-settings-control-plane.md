# 16. Agent Settings Control Plane

The Agent Settings Control Plane lets the Coordinator inspect desensitized configuration and perform owner-approved runtime switches through one policy-annotated registry (`CAIRN_API_OPS` in `packages/shared/src/client-api/registry.ts`), keeping prompt prefixes cache-stable and high-risk mutations isolated.

## Architecture Flow

```mermaid
flowchart LR
  Owner["Owner (apps/nsh Settings)"] -->|"Toggle 4 groups"| Policy["CAIRN_API_OPS + agentPolicy"]
  Coord["Coordinator"] -->|"Dynamic 1-line identity"| Cache["Prompt-Cache-Safe Context"]
  Coord -->|"On-demand read/write"| Gate{"Risk & Group Gate"}
  Policy --> Gate
  Gate -->|"low (group on)"| Direct["Execute Operation"]
  Gate -->|"confirm (group on)"| Proposal["action-proposals Approval Card"]
  Proposal -->|"Owner approves"| Direct
  Gate -->|"forbid or group off"| Deny["Omitted + HTTP 403"]
```

## Single Registry SSOT (`CAIRN_API_OPS`)

Every operation in `packages/shared/src/client-api/types.ts` and `packages/shared/src/client-api/registry.ts` is the single source of truth for CLI commands, UI calls, and Coordinator tool exposure. The control plane extends `CairnApiOpDef` with one policy block:

```ts
agentPolicy: {
  group: 'read-settings' | 'switch-runtime' | 'workspace-ops' | 'confirm-actions';
  risk: 'low' | 'confirm' | 'forbid';
  readOnly?: boolean;
}
```

A full-enumeration contract test enforces that every registered operation declares a valid `agentPolicy` so new routes enter the control plane explicitly rather than by omission.

## The Four Permission Groups

| Group | Purpose | Default Risk Profile |
| --- | --- | --- |
| `read-settings` | Read-only snapshots of desensitized Settings, live quota %, and backup account pools | `low` (`readOnly: true`) |
| `switch-runtime` | Reversible active model, account, or runtime switching | `low` |
| `workspace-ops` | Project, workspace, and task coordination actions | `low` or `confirm` per op |
| `confirm-actions` | State-changing operations requiring explicit human sign-off | `confirm` |

Owners toggle each group independently in Settings. Disabling a group immediately blocks both tool registration and server-side dispatch for every operation in that group.

## Prompt-Cache-Safe Runtime Context

Volatile values never enter the gated static prompt templates (`packages/shared/src/prompts/` and `apps/server/src/prompts/`):

1. **Dynamic 1-line identity**: Coordinator turns inject a single compact runtime line carrying `harness`, `machine`, and `activeAccount` outside the cached prompt prefix.
2. **On-demand read-only tools**: Live quota percentages, backup account pools, and desensitized Settings snapshots are fetched only when requested via `read-settings` tools, preventing cache invalidation across turns.

## Three-Tier Risk Isolation

| Tier | Examples | Tool Registration | Server Enforcement |
| --- | --- | --- | --- |
| `low` | Read desensitized settings/quota, reversible model/account switch | Exposed when group is enabled | Executes directly when group is enabled; `403` if group is disabled |
| `confirm` | Sensitive workspace mutations, external side effects | Exposed as proposal-only when group is enabled | Routed through `apps/server/src/services/actions/action-proposals.ts` approval card; executes only after owner approval |
| `forbid` | Raw secret reads, account deletion, billing and extra-usage mutations | Physically omitted from Coordinator tool registration | Always rejected with HTTP `403` server-side |

Caller trust also constrains risk tiers per turn. When the turn's bridge-bound `callerTrust` is `peer` or `external` rather than the authenticated owner, `confirm` operations and any mutating `workspace-ops` operation are proposal-only through `action-proposals.ts` and require explicit owner approval, merge/permission operations are denied outright, and `forbid` operations stay omitted and rejected with `403`. `owner` and direct `coordinator` turns keep the tier table above unchanged.

## Native Client UX Compatibility

Adding per-group Agent tool toggles in `apps/nsh` Settings preserves the existing `ModelsSection` (`apps/nsh/src/components/ModelsSection.tsx`) explicit account-switch and drag-order behavior unchanged. Owners keep deterministic manual ordering while controlling which capability groups the Coordinator may invoke.

## Formal Verification & Related Documents

- Formal state model: `docs/tla/runtime/SettingsControlPlane.tla` (`ForbidNeverExecutes`, `ConfirmRequiresApproval`, `DisabledGroupBlocksCall`, `ForbidNeverRegistered`).
- [06. Models, Accounts & Routing](./06-models-accounts-and-routing.md)
- [10. Security, Formal Verification & Operations](./10-security-verification-and-operations.md)
- [12. Protocol Contracts, Wire Schemas & Performance Budgets](./12-protocol-contracts-and-schemas.md)
- [15. Contributor & Local Engineering Guide](./15-contributor-engineering-guide.md)
- [3-Layer Verification Loop](../ops/verification-3-layer.md)
