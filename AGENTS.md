# Cairn

One always-on control plane (`apps/server`, SQLite + Drizzle) coordinates work; outbound-only runners (`apps/daemon`, using `packages/oar-runtime/`) execute close to repos and devices; the native client (`apps/nsh`) renders via bootstrap snapshot and realtime invalidation.

## Before every task

Run `git fetch origin main` and read `AGENTS.md` and any linked docs from `origin/main` (never from a stale local `HEAD` or cached prompt). Subagent and delegation briefs for stateful, async, or lifecycle changes (including `apps/nsh` client state machines) must explicitly cite Layer 1 (`docs/ops/verification-3-layer.md` / `docs/tla/`).

## Where to read before designing or editing

| Touching | Read or run first |
|---|---|
| Architecture or design discussions | `docs/architecture/`, `docs/ops/verify-stack.md`, `docs/ops/verification-3-layer.md` |
| Account routing, quota refresh, or pool rotation | `docs/ops/account-routing-playbook.md`, `docs/architecture/06-models-accounts-and-routing.md` |
| `apps/server/` | `apps/server/AGENTS.md` |
| `apps/daemon/` or `packages/oar-runtime/` | `apps/daemon/AGENTS.md` (`packages/oar-runtime/` is the OAR adapter seam: `scripts/gates/oar-boundary-gate.mjs`) |
| System boundaries, daemon probing/lifecycle, coordinator/merge queue, protocols, storage, or `docs/architecture/` | `ARCHITECTURE.md` and the owning `docs/architecture/<N>-*.md` first |
| `apps/nsh/` | `apps/nsh/AGENTS.md`; page map: `node scripts/testing/nsh-feature-map.mjs list` |
| Model prompt text | `docs/ops/prompts.md` (how to write, measure and grow it). It lives only in `packages/shared/src/prompts/` and `apps/server/src/prompts/`; a PR touching them needs the owner's `approved` label (`scripts/gates/prompt-approval-gate.mjs`) |
| `infra/systemd/` | `infra/systemd/AGENTS.md` |
| Landing on `main` or production checks | `docs/ops/landing.md`, `docs/ops/production-checks.md` (`cairn/task-*`: `node scripts/ops/landing/ship-cairn-task.mjs`) |
| Verifying changes (path-to-gate matrix, 3x3 real-model core evals, TLA+, red-first gates, CLI-only backend, native `apps/nsh`) | `docs/ops/verification-3-layer.md` and `scripts/gates/chain-verification-matrix.json` (enforced by `scripts/gates/chain-verification-gate.mjs`) |
| `scripts/ops/landing/{land,github-ci-evidence}.mjs` or `.github/workflows/` | `docs/ops/ci-playbook.md`; pass `node --test scripts/ops/landing/merge-queue-invariants.test.mjs`; PRs touching `.github/workflows/` need the owner's `approved` label (`scripts/gates/prompt-approval-gate.mjs`) |
| The composer of `apps/nsh` (main box, selected text, annotations) | One component, look fixed by the owner: `scripts/gates/nsh-composer-lock.test.mjs`; a PR touching its files needs the owner's `approved` label (`scripts/gates/prompt-approval-gate.mjs`) |
| Running evals, diagnosing eval failures, or touching `eval/` | `docs/ops/eval-playbook.md` (anti-overfitting and CLI-only rules enforced by `scripts/gates/eval-overfit-gate.mjs` and `scripts/gates/eval-cli-only-gate.mjs`) |
| `infra/`, `docs/` | `docs/deploy/self-hosted-vps.md`, `docs/README.md` |

## Invariants

- **Single path**: retire replaced code in the same change. Put user-visible state in the server API and machine capabilities behind the runner interface.
- **Issues**: track every non-trivial task, bug, or follow-up as a GitHub issue before implementing, and reference the issue number in commits and PRs. Create issues with `node scripts/ops/landing/issue-create.mjs --type <Bug|Feature|Task> --priority <P0|P1|P2|P3> --title "..."` so GitHub's native `Type` and `Priority` (P0 now, P1 next, P2 later, P3 someday) are set atomically; `scripts/gates/issue-fields-gate.mjs` (`.github/workflows/issue-fields.yml`) auto-closes any non-relay issue missing either field and auto-reopens it once both are set. Start a Feature or Task on your own only when it has the label `ready-for-agent`, which only the owner's yes puts there (`docs/ops/landing.md`, "Which issues an agent may start by itself").
- **Split before starting**: when an issue needs more than one PR, make each part that ships by itself a sub-issue, or list the PRs of one piece of work as a checklist first, serialize overlapping files/routes via `dependsOn` while running disjoint PRs in parallel, and land them in order (`docs/ops/landing.md`, "Splitting a large issue").
- **Git and landing**: work in an isolated worktree, stage explicit paths, commit as `xiechimon <157263579+xiechimon@users.noreply.github.com>`, skip postinstall unless authorized, keep history non-destructive (`git worktree remove --force <path>`), and leave other lanes' processes alone. Land via `node scripts/ops/landing/land.mjs` (merge queue; direct pushes to `main` are refused). Never pass `--admin` to merge a pull request without explicit owner approval for that exact pull request.
- **Claim manual work**: open a Draft PR referencing `Refs #<issue>` up front so automated workers skip it.
- **Shared controls**: ask the owner before an action whose effect reaches past your own task, such as a label, a ruleset or a queue setting. Your own branch, pull request and landing are yours to run.
- **Public text**: write issues, pull requests, comments and commits for a reader who has only this repository: name files by repository path, link public pages, and put screenshots and recordings in `cairn-evidence`. Links for the owner go in the chat reply (`scripts/gates/public-content-gate.mjs`).
- **Failed pull requests**: when a check fails or the queue drops your pull request, find where the mistake started, fix it there and land a guard in the same pull request. Steps: `docs/ops/landing.md`, "When a pull request fails". Verify an update or cleanup by final on-disk state (such as file hashes) on the target OS, never by exit code or a resolved promise alone. Treat non-blocking shutdown (detach) as still holding file and directory handles until the process exits, and never silently fall back into the directory being replaced. Confirm paths, first-run screens, stdin and cache assumptions on the target runner before coding. Run pure-logic tests on Ubuntu; reserve Windows and macOS runners for native file-lock or OS-specific tests.
- **Prompt language**: text for a model is English, and the model answers in the user's language (`apps/server/test/prompts-hold-no-repo-leftovers.test.ts`).
- **Wording**: rules, docs, comments and prompts state what is true now and what to do. A limit names the exact action and its reason. When a mistake prompts an edit, rewrite the sentence that led to it; the history belongs in the issue.
- **Doc voice**: write plain, short, second-person sentences. State what is true now and what to do; cut fluff and filler phrases.
- **Architecture & docs**: whenever a design or architecture changes, update the architecture doc in the same PR. Edit an existing owning section in `docs/architecture/<N>-*.md` in place whenever one covers the topic; create a new numbered `docs/architecture/<N>-*.md` file only when it is a genuinely new module or domain with no owning section in any existing doc (and link a new file from `ARCHITECTURE.md` and `docs/README.md`). Never append chronological paragraphs to the bottom and never write a separate doc for each small change. Keep one owning doc per architecture invariant and link to it elsewhere. Document *why*, boundaries, and invariants—not line-by-line code restatements. Discuss core architectural changes with the owner before editing; do not silently alter them or stack band-aid patches.
- **Prior art before design changes**: research prior art before changing designs or touching core architecture directories (`scripts/gates/arch-doc-sync-gate.mjs`).
- **Secrets**: keep secrets on the server or in the approved secret channel.
- **Checks and hygiene**: 3-tier verification: (1) `docs/tla/` TLA+ models, (2) invariant contracts + `apps/nsh/feature-map` (`scripts/gates/nsh-feature-map.test.mjs`), (3) live golden journeys. Caps: advisory large-file reminder at 1200 lines (`scripts/gates/file-lines-ratchet.mjs`), 500 KB blobs (`scripts/gates/large-blob-gate.mjs`; media in `cairn-evidence`), dead exports (`scripts/ops/quality/hygiene-ratchet.mjs`). Run one focused test locally (`CAIRN_LOCAL_HEAVY=1` for full suites) and `pnpm exec biome check <paths>`. Temporarily route all backend (`apps/server`, `apps/daemon`, `packages/`) tests and heavy builds exclusively to the dedicated Linux cloud build host (`gcloud`). Regression tests must fail on parent (`node scripts/testing/red-on-parent.mjs -- <test cmd>`). Keep boundaries aligned with `scripts/gates/oar-boundary-gate.mjs`.
- **Repro governance loop**: centralize client storage keys in `apps/nsh/src/lib/storage-keys.ts` (`scripts/gates/nsh-storage-keys-gate.test.mjs`); use `apps/nsh/test/journey-fixtures.ts` for fresh/signed-in/upgrade journeys; verify release notes via `scripts/ops/release/verify-release-notes-smoke.mjs`; run all native `apps/nsh` UI tests, screenshots, and video recordings exclusively on the dedicated Mac mini test host via `node scripts/ops/verify/macmini-nsh-verify.mjs screenshot|record <test-relpath>` (isolated `/tmp` detached worktree guarded by `/tmp/cairn-qa-macmini-nsh.lock`, no PR required; never run on a developer workstation or touch `~/.cairn`, prod/dev bundle IDs, or ports 8785/8790). Deliver UI acceptance reports by channel: Cairn Worker tasks attach one self-contained HTML report with embedded real media via `attach_file` (rendered in `AnnotatedPage`, no `:18931` duplicate); only external fleets without `attach_file` publish to `:18931`.
- **Edge cases**: feature PRs mark the 6-category checklist (`PASS` / `N/A`) in `docs/ops/verify-stack.md`.
- **Judgment and replies**: judge design from any Cairn user's seat; ask the owner when real model access is missing; reply to the owner in Chinese with clear before/after scenarios.

## Directory Topology & Live Ratchets

<!-- BEGIN:DIRECTORY-TOPOLOGY -->
| Slice | Root | Target Buckets | Root Cap | Ratchet | Responsibility |
|---|---|---|---|---|---|
| `shared` (#8199) | `packages/shared/src` | `contracts/`, `tools/`, `roles/`, `models/`, `protocol/`, `prompts/`, `i18n/`, `ui-tokens/`, `node/` | 2 | `scripts/gates/architecture/ratchets/shared.json` | Shared contracts, Dune tool/role slots, model catalogs, wire protocol, prompts, i18n, UI tokens, and Node-only helpers. |
| `oar-runtime` (#8184) | `packages/oar-runtime/src` | `engine/`, `harnesses/`, `mcp/`, `prompt/`, `quota/`, `compaction/`, `usage/`, `bin/` | 2 | `scripts/gates/architecture/ratchets/oar-runtime.json` | Exclusive @botiverse/oar and @earendil-works/pi-ai adapter seam: unified AgentEngine, defineHarness (with listModels), HostToolsKernel MCP, prompt/quota/compaction/usage. |
| `server` (#8182) | `apps/server/src` | `db/`, `state/`, `accounts/`, `runtime/`, `memory/`, `search/`, `integrations/`, `machines/`, `system/`, `routes/`, `lib/`, `prompts/` | 2 | `scripts/gates/architecture/ratchets/server.json` | Control-plane API, Drizzle DB, Paseo-style single-writer state/ modules, accounts & system services, AgentEngine runtime, memory/search, integrations, machines, routes, and prompts. |
| `daemon` (#8186) | `apps/daemon/src` | `engine/`, `inventory/`, `workspace/`, `machine/`, `sync/`, `updater/`, `backend/` | 3 | `scripts/gates/architecture/ratchets/daemon.json` | Outbound-only runner daemon: execution engine, host/account inventory, workspace management, machine capabilities, skills/MCP sync, self-updater, and backend link. |
| `nsh-src` (#8183) | `apps/nsh/src` | `ui/`, `features/`, `store/`, `api/`, `i18n/`, `lib/` | 0 | `scripts/gates/architecture/ratchets/nsh-src.json` | Native client TSX layers with .desktop.* / .mobile.* suffixes (zero mobile/ silo): UI primitives, feature slices, reactive store, server API client, i18n, and stateless lib. |
| `nsh-root-tests` (#8200) | `apps/nsh` | `test/` | 0 | `scripts/gates/architecture/ratchets/nsh-root-tests.json` | Eliminates flat root apps/nsh/*.test.ts(x) files by relocating all tests into apps/nsh/test/<feature>/. |

- **Dune Slots (v1.0.0 FROZEN)**: `defineTool` (packages/shared/src/tools), `RoleProfile` (coordinator.ts, worker.ts, helper.ts, side-chat.ts, oneshot.ts), `defineHarness` (id, capabilities, quotaNormalizer, preambleFallback, translator, listModels), single-writer `apps/server/src/state/<entity>/{index.ts,internal/}`.

### Live Ratchet & Baseline Counts

| Source | Remaining | Detail |
|---|---:|---|
| `scripts/gates/architecture/ratchets/*.json` | 1 | 5/6 locked; unlocked: `server` (0 unplaced, 1 legacyDir) |
| `scripts/gates/api-route-ssot-baseline.json` | 0 | 0 hardcoded routes |
| `scripts/gates/dune-slot-ratchet.json` | 0 | 0 exceptions (max 0) |
| `scripts/gates/nsh-motion-baseline.json` | 67 | 20 files |
| `scripts/gates/nsh-reachable-baseline.json` | 0 | 0 entries |
| `scripts/gates/nsh-ui-ssot-baseline.json` | 0 | 0 files |
| `scripts/gates/platform-parity-ratchet.json` | 0 | ts=0, rust=0 |
| `scripts/gates/type-escape-baseline.json` | 284 | asUnknownAs=272, asAny=0, biomeIgnore=12 |
<!-- END:DIRECTORY-TOPOLOGY -->
