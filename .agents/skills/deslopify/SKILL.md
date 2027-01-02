---
name: deslopify
description: Run a read-only simplification survey of Cairn control plane, runner, OAR seam, shared contracts, native nsh client, and tests against ARCHITECTURE.md, or implement findings the owner selected from a previous round.
---

# Deslopify

## Survey

Default to a read-only survey for simplification requests (including "run another round") without modifying the working tree or creating report files in the repository. Run `git fetch origin main` and inspect `origin/main` (or the caller-specified slice or pull request range via git without switching branches), recording the exact inspected short SHA. Check recent merges (`git log origin/main`), open pull requests (`gh pr list`), open issues, and prior owner decisions before reviving a tracked or intentionally deferred proposal. Look beyond the previous round's modules when evidence points elsewhere.

Step back from incremental commit history and read the target slice as a whole against `ARCHITECTURE.md` (especially `Intentional Boundaries & Test Restraint`), `CONTEXT.md`, `AGENTS.md`, and `node scripts/gates/list-gate-invariants.mjs`. Match what "simpler" means to each layer's role:

- `apps/server`: single-writer SQLite state transitions, explicit transaction and CAS boundaries, and direct state access free of pass-through wrapper services.
- `apps/daemon` and `packages/oar-runtime`: lean outbound-only runner paths and one `@botiverse/oar` adapter seam free of duplicate caches or retired harness shims.
- `packages/shared`: minimal cross-package wire and schema truth.
- `apps/nsh`: direct reactive `app-store` signals, `.desktop.*` and `.mobile.*` parity, zero signal writes inside effects or component bodies, and zero dead-wire controls.
- `test/` and `scripts/gates/`: observable behavioral oracles (`cairn` CLI, isolated server and runner flows, real component actions) and gates that inspect live tracked files on disk.

Both targeted cleanups and deeper boundary redesigns are in scope when they remove real friction or reveal a stronger invariant. Trace each candidate through real callers and observable tests, and focus on structural simplification over cosmetic churn.

Useful starting lenses:

- **Workspace barrels and post-refactor residue**: `scripts/ops/quality/hygiene-ratchet.mjs` (Knip) treats root barrel exports of `packages/shared` and `packages/oar-runtime` as used public surfaces. Trace barrel re-exports through to real `apps/*` production callers, collapse parallel boolean flags into discriminated state unions (`Todo.phase`, `OarSessionStatus`), and retire leftover scaffolding from completed refactors (`merge-gate`, `helper`, `step_*`).
- **Intentional boundaries and protected surfaces**: Consult `Intentional Boundaries & Test Restraint` in `ARCHITECTURE.md` so deliberate design boundaries (such as `subdir-agents-lazyload.ts` for external user repositories, readable historical `OarSessionKind = 'helper'` rows, immutable `apps/server/drizzle/` migrations, and historical `docs/tla/{merge-gate,step-claim}` models) are distinguished from live defects. Check `scripts/gates/prompt-approval-gate.mjs` and `scripts/gates/regression-locks.json`, and flag whenever a proposal touches owner-approved paths.
- **Vacuous gates and test restraint**: Verify that gates read live filesystem or AST state rather than hardcoded mirror constants. Flag vacuous tests iterating over retired directories, white-box `readFileSync` source-string or line-count assertions already enforced by TypeScript or `file-lines-ratchet.mjs`, brittle error-substring checks, and multi-second historical tests whose production surfaces no longer exist.
- **Architecture and vocabulary drift**: Cross-check `ARCHITECTURE.md`, `CONTEXT.md`, `docs/README.md`, and `docs/architecture/*.md` against live code and recent merges so stale mental models do not steer future agents astray.

Open the report with the inspected short SHA, surveyed scope, and round constraints. Rank worthwhile findings into three buckets:

1. Straightforward internal simplifications and low-value or vacuous test cleanups.
2. Cross-module boundary, state representation, or protocol/API redesign proposals (flagging protected-surface or multi-PR split requirements).
3. Verified or suspected correctness bugs and contract/spec drift (explicitly labeling verified facts vs suspected inferences).

For each finding, cite exact file paths, line ranges, symbols, and real call sites; explain why the change helps given that file's role; state any protocol, schema, or UI impact; and name the exact observable test, `cairn` CLI command, TLA+ check, or native `macmini-nsh-verify.mjs` verification that distinguishes a correct change. An empty or short list is a valid outcome. End the survey after reporting so the owner can choose what to implement.

## Implement selected findings

Carry owner-selected items and review constraints forward. Split multi-PR work into ordered slices per `docs/ops/landing.md` (`issue-create.mjs`, Draft PR `Refs #<issue>`, `pr-size-split-gate.mjs`), keeping trial-and-error out of commit history.

Retire replaced implementations in the same change (single path). When simplifying code exposes a sharper boundary or intentional non-goal, update `ARCHITECTURE.md` or the owning `docs/architecture/<N>-*.md` in place.

Verify every claim through Cairn's 3-layer workflow (`docs/ops/verification-3-layer.md`): prove bug fixes fail on parent (`node scripts/testing/red-on-parent.mjs -- <test cmd>`), run TLC checks when stateful runtime paths or `docs/tla/` change, record `[backend-cli-verified]` with real `cairn` CLI output for `apps/server/src/` or `apps/daemon/src/` behavior changes, render real Mac mini native screenshots or recordings (`node scripts/ops/verify/macmini-nsh-verify.mjs`) for `apps/nsh` user-visible changes, and land via `node scripts/ops/landing/land.mjs`.
