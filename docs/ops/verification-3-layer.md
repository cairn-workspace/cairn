# 3-Layer Verification Loop

Every non-trivial Cairn change flows through three ordered verification layers: **model** the state machine before writing complex code, lock behavior with **red-first** contracts and static gates, and prove the real **user surface** end to end. This applies equally to backend (`apps/server`, `apps/daemon`) and native client state machines (`apps/nsh/src/store/`, `apps/nsh/src/lib/`).

Split a large issue into its PRs before Layer 1 ([landing.md](landing.md), "Splitting a large issue"). The first PR carries the Layer 1 model for the whole change; every PR runs Layers 2 and 3 for its own part.

## Order of Execution

```text
Layer 1: TLA+ model (when stateful or concurrent)
  -> Layer 2: Red-first thin contracts + interleaving / negative controls + static gates
    -> Layer 3: Real user-surface acceptance (cairn CLI / native apps/nsh action-through)
```

| Layer | Trigger | Artifact / Command | Pass Criterion |
| --- | --- | --- | --- |
| **Layer 1: Formal model** | Stateful, async, or concurrent lifecycle changes (backend/daemon AND `apps/nsh` client stores/queues/caches) | Compact spec (~60 lines) + `.cfg` under `docs/tla/runtime/` | TLC reports zero invariant violations for `Mut = "none"`, flags every `Mut` negative control, and the spec is registered in `docs/tla/README.md` (`scripts/gates/tla-inventory-gate.test.mjs`) |
| **Layer 2: Contracts & gates** | Every code change | Minimal contract/invariant test + deterministic state-machine interleaving test (for stateful changes) + multi-entity sibling negative controls + `node scripts/testing/red-on-parent.mjs -- <test cmd>` + static gates below | New test goes _red_ on parent and green on head; every static gate exits `0` |
| **Layer 3: User-surface acceptance** | Every backend or `apps/nsh` behavior change | Runs directly from the current **source build** (never waiting for a packaged build). Backend: isolated server + real `cairn` CLI. Frontend & real agent: `vp.mjs launch --real-agent` + `vp.mjs drive nsh-native agent-walk`, and `node scripts/ops/verify/macmini-nsh-verify.mjs screenshot|record <test-relpath>` on Mac mini | Real CLI flows succeed end to end; real agent turns (tools, dispatch, task results) run from source in the real window; every new/changed interactive control is exercised end to end against real server+daemon (no `bridgePending`/stub fallback); split skeleton PRs keep parent open until the final wired PR passes; every rendered pixel is inspected in Light mode and delivered via the channel's single carrier (Cairn Worker: self-contained `attach_file` HTML; external fleets without `attach_file`: `:18931` report hub) |

## Layer 1: Model Before Complex Code

Write a compact TLA+ spec under `docs/tla/runtime/` (~5 min, ~60 lines) before implementing:

- Backend/daemon stateful coordination, presence/caching races, lease/lock ownership, or permission-dispatch transitions.
- Native client (`apps/nsh/src/store/`, `apps/nsh/src/lib/`) async state machines: persistent queues/outbox, optimistic message ledgers, conditional 304/snapshot cache refresh (see `docs/tla/runtime/BootstrapSnapshotRefresh.tla`), cross-module state coupling (such as annotations paired with an offline outbox), and reconnect replay.

Every `docs/tla/runtime/<Name>.tla` must ship a baseline `docs/tla/runtime/<Name>.cfg` and be listed in `docs/tla/README.md`. Models that declare a `Mut` constant must document their negative-control values in the spec header or ship variant `.cfg` files (checked by `node --test scripts/gates/tla-inventory-gate.test.mjs`).

Skip Layer 1 for stateless helpers, copy changes, or pure visual tweaks.

## Layer 2: Red-First Thin Contracts & Static Gates

1. List the failure modes and write thin invariant/contract tests that go _red_ on the parent commit (`node scripts/testing/red-on-parent.mjs -- <test cmd>`).
2. **State-machine randomized interleaving tests**: whenever a change touches stateful, async, queue, cache, or cross-module state machines (especially in `apps/nsh/src/store/` and `apps/nsh/src/lib/`, as well as backend/shared controllers), include a **deterministic seeded randomized interleaving property test** (`fast-check` in Vitest, or a deterministic seeded PRNG in `nsh test` under `apps/nsh/test/`; see `packages/shared/test/p2p-fallback-property.test.ts` and `apps/server/test/merge-queue-property.test.ts`). Do not use fixed `setTimeout` waits. Shuffle action sequences such as `send`, `offline`, `5xx`, `reconnect`, `withdraw`, `restart`, and `stale-reply`, assert the core invariants after every step, and confirm the test goes _red_ on the parent commit via `red-on-parent.mjs`.
3. **Multi-entity negative control rule (anti-single-fixture)**: whenever logic queries, aggregates, updates, or transitions state keyed by ownership or composite identifiers (`scopeKey`, `fileName`, `hostKey`, `teamId`, `todoId`, `conversationId`), the Layer 2 fixture must place **at least two sibling entities** under the same parent (for example, `a.html` and `b.html` in the same session scope, or two queued messages in the same host/scope queue). Mutating or delivering entity A must assert that sibling entity B stays unchanged.
4. **Fallible user actions (3-state UI contract)**: every user-triggered action that can fail must expose and test all three user-visible states (**pending** progress indicator with duplicate-submit prevention, **success** updated result or clear acknowledgement, and **failure** actionable inline error kept visible until retry or dismiss). Assert what the user sees and can do, not internal fields or logs.
5. **Real dependencies over mocks (including auth)**: server and daemon tests default to real SQLite (`openMemoryDb` with migrations), real temp directories, and real Hono routes (`bootServer`). For internal authentication (sessions, device tokens, API keys, cross-team isolation), seed real rows in `openMemoryDb()` and exercise the real auth middleware across unauthenticated (`401`), invalid token (`401`), cross-team (`403`/`404`), and authorized (`200`) cases. Mock only outermost external vendor HTTP boundaries (`fetchImpl` for GitHub, LLM vendors, IM, or APNs); keep internal services unmocked and verify real end-to-end auth/device flows (including user-visible codes, polling, and Cancel paths) against a live isolated stack in Layer 3.
6. **Protocol schema purity & forward compatibility**: keep shared wire schemas structural (keep `.transform()` / `.preprocess()` normalization outside wire schema definitions) and preserve forward compatibility for unknown variants in lists.
7. Implement until those tests pass on the minimal code path.
8. Run the static gates that cover the touched surface:
   - Backend acceptance CLI-only discipline: `node --test scripts/gates/backend-cli-acceptance-gate.test.mjs` and `node scripts/gates/eval-cli-only-gate.mjs`.
   - TLA+ runtime inventory and `Mut` pairing: `node --test scripts/gates/tla-inventory-gate.test.mjs`.
   - `CAIRN_API_OPS` policy completeness: verify every registered operation in `packages/shared/src/client-api/registry.ts` satisfies its contract test.
   - Repository hygiene: `pnpm exec biome check <paths>`, `node scripts/gates/file-lines-ratchet.mjs`, `node scripts/ops/quality/hygiene-ratchet.mjs`, and `node --test scripts/gates/knip-production-gate.test.mjs`.

## Layer 3: Real User-Surface Acceptance

Layer 3 always runs directly from the current **source build** in the isolated worktree (`pnpm exec tsx` for `apps/server` / `apps/daemon` and `nsh test` against `apps/nsh/App.tsx`) — never wait for a packaged build to verify a change.

- **Backend**: drive an isolated server strictly through real `cairn` CLI commands so every request traverses the same command parsing, auth, and `CAIRN_API_OPS` contract users invoke. Keep acceptance scripts free of raw `curl` or `fetch` calls to `/api/`. PRs modifying runtime files under `apps/server/src/` or `apps/daemon/src/` must include `[backend-cli-verified]` with a real `cairn <command>` execution snippet in the PR body/comments (or `[no-runtime-behavior-change: <reason>]` for pure internal refactors/types), enforced by `scripts/gates/backend-layer3-evidence-gate.mjs`.
- **Real agent from source (`verify-cairn`)**: launch an isolated source-build stack with a runner and this computer's host login via `node scripts/testing/verify-cairn/scripts/vp.mjs launch --real-agent`, then send a message in the real `apps/nsh` window and walk the resulting reply, tool activity, and dispatched tasks via `node scripts/testing/verify-cairn/scripts/vp.mjs drive nsh-native agent-walk --force -- --send="<prompt>"`.
- **Frontend (`apps/nsh`)**: render real native windows in an isolated `/tmp` detached worktree on Mac mini using the repo-local entry `node scripts/ops/verify/macmini-nsh-verify.mjs screenshot <test-relpath>` (Light-mode PNGs, supports `--ref <git-ref>` or local working tree without a PR) and `node scripts/ops/verify/macmini-nsh-verify.mjs record <test-relpath>` (H.264 MP4 recordings). External QA fleets targeting GitHub PR numbers continue using `macmini-nsh-screenshot.sh` / `macmini-nsh-record.sh` and `ios-nsh-screenshot.sh` / `ios-nsh-record.sh`. Inspect every captured frame pixel by pixel and deliver through the channel's single report carrier: Cairn Worker tasks attach one self-contained HTML report with embedded real media via `attach_file` (rendered in `AnnotatedPage`, no `:18931` duplicate and no external `<script>` blocked by `PAGE_PREVIEW_CSP`); only external fleets without `attach_file` publish to the `:18931` report hub. PRs modifying `apps/nsh/src/{components,ui,mobile,store,hooks}/` or `App.tsx` must include visual evidence URLs plus `[nsh-screenshot-verified]` (or `[video-self-verified]`, or `[no-visual-change: <reason>]` for genuinely non-visual internals), enforced by `scripts/gates/nsh-visual-evidence-gate.mjs` and server-side `worker-artifact-check.ts`.
- **Cross-surface interactive video (all user surfaces)**: static PNG screenshots alone suffice only for pure static copy, layout, or color tweaks. Every interactive flow (clicking controls, rapid toggles, navigation transitions, gesture sheets, modal flows) across macOS desktop (`node scripts/ops/verify/macmini-nsh-verify.mjs record` or fleet `macmini-nsh-record.sh`), iOS mobile (`ios-nsh-record.sh`), and Windows/Linux desktop must include an H.264 MP4 recording plus keyframes proving the user trigger end to end from normal entry.
- **Hot-path performance budgets**: PRs touching interactive controls, model/effort selectors, streaming views, or rendering hot paths must run a rapid-interaction stress test from normal entry and report Before/After numbers: per-action latency, host-process `%CPU` sampled strictly during the burst window, request coalescing count, and `0` `warn a signal was written in an effect` / `in a component body` warnings.
- **Action-through verification (no dead-wire controls)**: static screenshots alone do not pass interactive features. Every new or modified interactive control (button, switch, card action) must be pressed against a real isolated `apps/server` + `apps/daemon` stack with an observed state change; controls that hit `bridgePending`, placeholder toasts, no-op callbacks, or empty adapter maps (such as `adapters: {}`) fail Layer 3.
- **Split-PR parent issue fence**: intermediate skeleton or plumbing PRs split per `docs/ops/landing.md` (UI shell only, shared protocol library only, or server routes with no wired caller) must use `Refs #<parent>` (`--refs-only`), never `Closes #<parent>`. Only the final PR that wires the full path end to end and passes real Layer 3 action-through verification may use `Closes #<parent>`.

## Post-Merge Closed-Loop Boundaries

After landing on `main`, these existing flows close the full-site loop:

- **Checks on a running product**: `docs/ops/production-checks.md` (`scripts/ops/verify/agent-passage.mjs`).
- **Upgrade and dirty-state migration**: `apps/nsh/test/journey-fixtures.ts` and `scripts/gates/drizzle-drift-gate.mjs`.
- **Real-model behavioral regression**: `eval/README.md` (required when changing prompts, tools, memory, or drawings).

## Fix-and-Reverify Loop

When any layer fails, fix the root cause (single path, minimal change) and re-run starting from the affected layer through Layer 3 until every applicable layer exits green.

## Single-Source Path-to-Verification Matrix

The canonical machine-readable mapping from changed file paths across all 8 subsystems (core agent chain, account pool routing, daemon/OAR runtime, state machines, DB migrations, native `apps/nsh` UI, security/auth, and release/CI ops) to mandatory gates lives in `scripts/gates/chain-verification-matrix.json` and is enforced fail-closed in CI by `scripts/gates/chain-verification-gate.mjs`.

- **Core agent chain (`core-agent-chain`)**: any PR touching prompts, tools, memory, task dispatch, coordination, or compaction must add/update exam cases under `eval/` (or cite `[eval-covered-by: <case-id>]`) and report a `[core-eval-3x3]` JSON block from real Cairn CLI execution (`CAIRN_BEHAVIOR_MODEL=doubao/person-deepseek-v4-1-flash-261017 pnpm cairn eval run --suite <coordinator|memory|worker-tools> --repeats 3`, zero mocks, zero paid models) comparing `before` (`origin/main`, `repeats >= 3`, `incomplete: 0`) vs `after` (PR head, `repeats >= 3`, `incomplete: 0`) with measurable uplift (`after.pass > before.pass`, or `[refactor-non-regression: <reason>]` with `after.pass >= before.pass`).
- **Non-core chains**: follow the matrix's targeted L2 red-on-parent, simulation/eval, TLA+, L3 `cairn` CLI, or Mac mini `apps/nsh` gates rather than redundant LLM repeats.

## Single Source of Truth

This file and `scripts/gates/chain-verification-matrix.json` are the canonical definition of Cairn's verification workflow. Playbooks and agent docs point here rather than duplicating path lists.
