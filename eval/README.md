# Cairn eval suite

Quick commands for `pnpm cairn eval`. For workflow rules, anti-overfitting defenses, private holdout isolation, single-track OAR runtime rules, and adding a suite, read [`../docs/ops/eval-playbook.md`](../docs/ops/eval-playbook.md).

```bash
pnpm cairn eval list
pnpm cairn eval audit
pnpm cairn eval cases --suite coordinator --split dev --limit 5
pnpm cairn eval verify --suite security
pnpm cairn eval verify --suite html
pnpm cairn eval run --suite deterministic
pnpm cairn eval run --suite coordinator --split dev --repeats 1 --out /tmp/coordinator.json
pnpm cairn eval run --suite memory --mode retrieval-only --split all --out /tmp/memory-l1.json
pnpm cairn eval baseline capture --run /tmp/memory.json
pnpm cairn eval compare --baseline eval/baselines/memory.json --run /tmp/memory.json
pnpm cairn eval intake --run /tmp/coordinator.json
pnpm cairn eval report --runs /tmp/coordinator.json --html /tmp/eval.html
```

Enforced by:
- `scripts/gates/chain-verification-gate.mjs` + `scripts/gates/chain-verification-matrix.json` — fail-closed `[core-eval-3x3]` Before/After (`--repeats 3`, `incomplete: 0`, real CLI/free model) gate for prompts, tools, memory, task dispatch, coordination, and compaction.
- `scripts/gates/eval-cli-only-gate.mjs` — directory placement, CLI registration, real CLI routing, and real daemon execution.
- `scripts/gates/eval-overfit-gate.mjs` — code/exam separation (`approved` label) and zero benchmark decoy leakage into key production directories.
- `packages/shared/merge-gate-paths.json` — marks `eval/**` as `humanQueue.evalConfig`.
