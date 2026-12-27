# Automation Wake Contract (Draft Placeholder)

Refs #7495

## Scope

Replace the brittle `<noop/>` text sentinel on `automation_wake` with:

1. **Deterministic server-side pre-check**: query runtime/SQLite state and diff before invoking the LLM; short-circuit unchanged ticks at zero token cost.
2. **Fresh snapshot injection**: attach the live read-only state summary when semantic evaluation runs instead of relying on prompt reminders to call tools.
3. **Explicit notify tool contract**: silence is the default outcome on `automation_wake`; owner-facing delivery happens only through an explicit `notify_owner(message)` call.

## Delivery Plan

- PR 1: Layer 1 TLA+ model and negative counterexamples under `docs/tla/runtime/` verifying no missed actionable alerts and no spurious notifications.
- PR 2: Deterministic wake pre-check and live read-only snapshot injection.
- PR 3: Explicit `notify_owner` tool contract retiring `<noop/>` on `automation_wake`.
