# 3-Layer Verification Loop

Every non-trivial Cairn change flows through three ordered verification layers: **model** the state machine before writing complex code, lock behavior with **red-first** contracts and static gates, and prove the real **user surface** end to end.

Split a large issue into its PRs before Layer 1 ([landing.md](landing.md), "Splitting a large issue"). The first PR carries the Layer 1 model for the whole change; every PR runs Layers 2 and 3 for its own part.

## Order of Execution

```text
Layer 1: TLA+ model (when stateful or concurrent)
  -> Layer 2: Red-first thin contracts + static gates
    -> Layer 3: Real user-surface acceptance (cairn CLI / native apps/nsh)
```

| Layer | Trigger | Artifact / Command | Pass Criterion |
| --- | --- | --- | --- |
| **Layer 1: Formal model** | Stateful, async, or concurrent lifecycle changes | Compact spec (~60 lines) + `.cfg` under `docs/tla/runtime/` | TLC reports zero invariant violations for `Mut = "none"` and flags every `Mut` negative control |
| **Layer 2: Contracts & gates** | Every code change | Minimal contract/invariant test + `node scripts/testing/red-on-parent.mjs -- <test cmd>` + static gates below | New test goes _red_ on parent and green on head; every static gate exits `0` |
| **Layer 3: User-surface acceptance** | Every backend or `apps/nsh` behavior change | Backend: isolated server + real `cairn` CLI. Frontend: Mac mini native Light-mode screenshot and H.264 MP4 recording | Real CLI flows succeed end to end; every rendered pixel is inspected and published in Light mode to the `:18931` report hub |

## Layer 1: Model Before Complex Code

Write a compact TLA+ spec under `docs/tla/runtime/` (~5 min, ~60 lines) before implementing stateful coordination, presence/caching races, or permission-dispatch transitions. List every new spec in `docs/tla/README.md`.

Skip Layer 1 for stateless helpers, copy changes, or pure visual tweaks.

## Layer 2: Red-First Thin Contracts & Static Gates

1. List the failure modes and write thin invariant/contract tests that go _red_ on the parent commit (`node scripts/testing/red-on-parent.mjs -- <test cmd>`).
2. Implement until those tests pass on the minimal code path.
3. Run the static gates that cover the touched surface:
   - Backend acceptance CLI-only discipline: `node scripts/gates/backend-cli-acceptance-gate.test.mjs` and `node scripts/gates/eval-cli-only-gate.mjs`.
   - `CAIRN_API_OPS` policy completeness: verify every registered operation in `packages/shared/src/client-api/registry.ts` satisfies its contract test.
   - Repository hygiene and docs: `pnpm exec biome check <paths>`, `node scripts/gates/docs-path-gate.mjs`, `node scripts/gates/file-lines-ratchet.mjs`, `node scripts/ops/quality/hygiene-ratchet.mjs`, and `node --test scripts/gates/knip-production-gate.test.mjs`.

## Layer 3: Real User-Surface Acceptance

- **Backend**: drive an isolated server strictly through real `cairn` CLI commands so every request traverses the same command parsing, auth, and `CAIRN_API_OPS` contract users invoke. Keep acceptance scripts free of raw `curl` or `fetch` calls to `/api/`.
- **Frontend (`apps/nsh`)**: render real native macOS windows on Mac mini in an isolated worktree via `macmini-nsh-screenshot.sh` (Light-mode screenshots) and `macmini-nsh-record.sh` (H.264 MP4 recordings). Inspect every captured frame pixel by pixel and publish the evidence in Light mode to the `:18931` report hub.

## Fix-and-Reverify Loop

When any layer fails, fix the root cause (single path, minimal change) and re-run starting from the affected layer through Layer 3 until every applicable layer exits green.

## Single Source of Truth

This file is the canonical definition of Cairn's 3-layer verification workflow. Fleet playbooks (`FLEET-PLAYBOOK.md` on the QA host) stay as thin pointers back to this document.
