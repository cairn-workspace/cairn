# Eval Playbook

Cairn runs every evaluation through one entrypoint (`pnpm cairn eval`) against the real server, real CLI, and real daemon.

## Layout

| Path | Role |
|---|---|
| `eval/checks/` | Deterministic, non-LLM checks (for example `html-gate`). Run on every relevant change. |
| `eval/suites/<name>/` | Live LLM benchmark suites (`coordinator`, `memory`, `worker-tools`, `self-evolution`, `reply-drawing`, `suggest-replies`, `connectors-mcp`, `delivery-and-channels`). Each exposes `runner.ts` and runs through `startCairnCliDriver` or `runBehaviorCase`. |
| `eval/baselines/<suite>.json` | Saved reference run (`cairn-eval-run/1`) used by `compare`. |
| `eval/harness/` | Shared isolated server/CLI driver (`cairn-cli-driver.ts`), model runners (`cli-model.ts`), and runtime trace/isolation assertions (`trace-invariants.ts`). |
| `eval/cli/` | Unified CLI (`pnpm cairn eval`) and HTML report renderer. |

Check live suite counts, chains, and flags directly from `pnpm cairn eval list` and `pnpm cairn eval audit`.

## 4-Step Eval Loop

1. **Audit and select**: run `pnpm cairn eval audit` and `pnpm cairn eval cases --suite <name> --split dev` to confirm the target split and case IDs.
2. **Run through Cairn CLI**: execute `pnpm cairn eval run --suite <name> [--split dev|holdout|all] [--model <spec>] [--out <report.json>]`. The default model is `doubao/person-deepseek-v4-1-flash-261017`. Keep at most one Doubao live suite running at a time on a single machine.
3. **Compare and intake**: run `pnpm cairn eval compare --baseline eval/baselines/<suite>.json --run <report.json>` and `pnpm cairn eval intake --run <report.json>` to extract `FAIL` candidates (skipping `INFRA_ERROR`). Capture a new baseline with `pnpm cairn eval baseline capture --run <report.json>` after an intentional capability jump.
4. **Fix the root cause and re-verify**: fix the underlying production bug (leaving `eval/` unchanged while iterating), add a deterministic regression test that fails on parent, and re-run the affected suite.

## `dev` vs `holdout` Discipline

- Treat `dev` failures as debugging input: inspect trajectories, diagnose root causes, and iterate against `dev`.
- Reserve `holdout` for measuring generalization after a change is complete. Fix the general class of bug rather than tailoring prompts or heuristics to a single `holdout` case.
- Report `dev`, `holdout`, and `INFRA_ERROR` counts separately so infrastructure timeouts never mask or inflate capability scores.

## Trace and Isolation Invariants

Every live driver runs inside an isolated temporary `homeDir` and checks `assertEvalTraceAndIsolationInvariants` (`eval/harness/trace-invariants.ts`):

- Trace sequence numbers stay strictly increasing with zero duplicates.
- Eval runs write state only inside their temporary `workDir`, keeping host `~/.gemini`, `~/.claude`, `~/.agents`, and `~/.cairn` untouched.

## Adding a New Suite

1. Place deterministic checks under `eval/checks/<name>/` and live LLM suites under `eval/suites/<name>/runner.ts`.
2. Route user actions through `startCairnCliDriver` (or `runBehaviorCase`); for worker sandboxes, execute tasks through `connectOarMachineRunner`.
3. Register the suite in `eval/cli/index.ts` (`listSuites`, `buildAuditReport`, `VALID_CASE_SUITES`, `SUITE_CHAINS`, `buildSimpleSuiteInvocation`, and `main`) and add a display label in `eval/cli/html-report.ts`.
4. Pass `node scripts/gates/eval-cli-only-gate.mjs` and its negative-control tests (`node --test scripts/gates/eval-cli-only-gate.test.mjs`). The gate enforces directory placement, CLI registration, real CLI routing, and real daemon execution automatically.
