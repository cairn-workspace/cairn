# Eval Playbook

Single runbook for running, diagnosing, and evolving Cairn evaluations through `pnpm cairn eval` against the real server, CLI, and daemon.

## Layout

- `eval/checks/` — deterministic checks (run on relevant changes).
- `eval/suites/<name>/` — live LLM suites routed through `startCairnCliDriver` or `runBehaviorCase` (and `connectOarMachineRunner` for worker sandboxes).
- `eval/baselines/<suite>.json` — saved `cairn-eval-run/1` reference runs for `compare`.
- `eval/harness/`, `eval/cli/` — isolated server/CLI driver, model runners, trace/isolation assertions, and CLI/HTML reporting.

Inspect live suites, case counts, and chains with `pnpm cairn eval list` and `pnpm cairn eval audit`.

## 4 Single-Source Evaluation Principles (Option B)

Canonical contract: `docs/ops/verification-3-layer.md` and `scripts/gates/chain-verification-matrix.json` (enforced offline in CI by `scripts/gates/chain-verification-gate.mjs`).

1. **Core-chain trigger**: Any change touching prompts, tools, memory, task dispatch, coordination, or compaction (`core-agent-chain`) must add or update exam cases under `eval/` (or cite `[eval-covered-by: <case-id>]`).
2. **Real Cairn CLI + real free model (zero mocks, zero paid models)**: Run strictly through `pnpm cairn eval run --suite <coordinator|memory|worker-tools> --repeats 3` backed by `startCairnCliDriver` and a real daemon using logged-in Doubao CLI (`CAIRN_BEHAVIOR_MODEL=doubao/person-deepseek-v4-1-flash-261017`), or a verified free CLI fallback when Doubao ACP is unavailable (`CAIRN_BEHAVIOR_MODEL=codebuddy/hy4flash-free` or `CAIRN_BEHAVIOR_MODEL=opencode/iceman-free`, matching `^codebuddy/[a-z0-9._-]*free[a-z0-9._-]*$` or `^opencode/[a-z0-9._-]*free[a-z0-9._-]*$`); never use synthetic/prompt-only shortcuts or paid API/CLI models (such as `codebuddy/*-paid`, `gpt-*`, or `claude-*`).
3. **Local 3x3 Before/After + HEAD-bound offline evidence**: Run `Before (origin/main, --repeats 3)` vs `After (PR head, --repeats 3)` locally before opening or readying the PR (no self-hosted `tw-dev` CI eval runner). Verify measurable uplift with `incomplete: 0` and attach the `[core-eval-3x3]` JSON evidence block verified offline in CI.
4. **Non-core chains stay deterministic and fast**: Deterministic routing math, SSE transport, quota normalization, and pure UI layout follow their chain's targeted L2 red-on-parent, simulation, TLA+, L3 `cairn` CLI, or Mac mini `apps/nsh` gates instead of redundant LLM repeats.

## 4-Step Loop

1. **Select**: run `pnpm cairn eval audit` and `pnpm cairn eval cases --suite <name> --split dev` to confirm targets.
2. **Run**: execute `pnpm cairn eval run --suite <name> [--split dev|holdout|all] [--model <spec>] [--out <report.json>]`. Keep at most one Doubao live suite running per machine. If Doubao ACP has an outage, switch to a verified free CLI fallback (`CAIRN_BEHAVIOR_MODEL=codebuddy/hy4flash-free pnpm cairn eval run --suite <name> --repeats 3` or `CAIRN_BEHAVIOR_MODEL=opencode/iceman-free pnpm cairn eval run --suite <name> --repeats 3`) and record the exact fallback model string in the `[core-eval-3x3]` JSON block.
3. **Compare**: run `pnpm cairn eval compare --baseline eval/baselines/<suite>.json --run <report.json>` and `pnpm cairn eval intake --run <report.json>`. Report `dev`, `holdout`, and `INFRA_ERROR` separately. Update baselines via `baseline capture` only after an intentional general capability improvement.
4. **Fix the general class**: fix the production root cause, add a regression test that goes red on parent, and re-verify.

## Anti-Overfitting Rules (4 Defenses)

1. **Protect existing exam graders and baselines**: never weaken existing graders, harnesses, or baselines in a production fix PR. Adding new core-chain regression cases per Principle 1 is expected when `core-agent-chain` files change; modifying protected exam files (`cases.json`, `haystack.ts`, `grader.ts`, `runner.ts`, `real-coordinator.ts`, `real-cli-driver.ts`, `schema.ts`) alongside production code requires the owner's `approved` label (enforced by `scripts/gates/eval-overfit-gate.mjs`).
2. **Keep benchmark decoy vocabulary out of production**: fix ranking, tool routing, and contracts generically; never hardcode benchmark decoy words or prompt phrases into `apps/server/src/services/{memory,coordinator}/` or prompt files (enforced by `scripts/gates/eval-overfit-gate.mjs`).
3. **Verify generalization with paraphrases**: pair keyword-sensitive retrieval or behavior checks with paraphrased variants so hard-coded string patches fail immediately.
4. **Keep splits simple**: use in-repo `dev` (iterate/debug) and `holdout` (verify generalization after fixes). Never add single-machine local-only eval folders; if a blind set is ever needed across machines, host it in a separate private repository read only by CI.

## Single-Track Runtime

Route model execution through `packages/oar-runtime/` (ACP/OAR) so eval and production share one transport and native tool calling. Track new CLI adapters in `packages/shared/src/oar-harnesses.ts` and `packages/oar-runtime/` rather than adding parallel `eval/` shims (retiring the legacy Doubao `-p` text JSON shim is tracked in `#7207`).

## Trace and Isolation

Every live driver runs inside a temporary `homeDir` checked by `assertEvalTraceAndIsolationInvariants` (`eval/harness/trace-invariants.ts`): strictly increasing trace sequences and zero writes to host `~/.gemini`, `~/.claude`, `~/.agents`, or `~/.cairn`.

## Adding a Suite

1. Place deterministic checks under `eval/checks/<name>/` and live suites under `eval/suites/<name>/runner.ts`.
2. Route actions through `startCairnCliDriver` (or `runBehaviorCase`) and worker sandboxes through `connectOarMachineRunner`.
3. Register the suite in `eval/cli/index.ts` and add a label in `eval/cli/html-report.ts`.
4. Pass `node scripts/gates/eval-cli-only-gate.mjs` and its tests (`node --test scripts/gates/eval-cli-only-gate.test.mjs`).

## Eval Tiers (Capability `pass@k` vs Production Regression `pass^3`) & Graduation Rules

- **Capability tier (`tier: "capability"`, default)**: Exploratory or new-capability cases scored with `pass@k` (passes if at least 1 of `k` repeats succeeds).
- **Production Regression tier (`tier: "regression"`)**: Strict `pass^3 = 100%` consecutive pass requirement across at least 3 repeats (`REGRESSION_PASS_POW_K = 3`). Even 1 failed repeat out of 3 fails the tier (`regression_flake`) — never average away flakes.
- **Conciseness & Discipline Grader**: `coordinator` cases may enable `expect.conciseness` (`forbidPreamble`, `forbidToolLeak`, `maxChars`) to deterministically fail synthetic filler preambles and leaked internal tool names/markup while allowing concise direct replies.
- **Bug -> Permanent Regression Graduation**:
  1. Reproduce the production bug on `origin/main` and capture the minimal deterministic seed/input.
  2. Add a case with `tier: "regression"` and deterministic expectations (never mock the coordinator or model).
  3. Prove red-on-parent before the fix, then require 3/3 consecutive green runs (`pass^3 = 100%`) after the fix.

### Registered Production Regression Cases

- **`reg-8995-released-landing-diagnostic`** (`tier: "regression"`, `REGRESSION_PASS_POW_K = 3`, `pass^3 = 100%`, primary + paraphrased holdout `reg-8995-released-landing-diagnostic-holdout`): verifies in `apps/server/test/inspect-task-beforeseq-and-landing.test.ts` that a coordinator inspecting a released `waiting_merge` task receives persisted `lastLandingAttempt` metadata and paginates backward past the 50-event tail via `inspect_task(beforeSeq: nextBeforeSeq)`.
