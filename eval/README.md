# Cairn eval suite

Evaluation code lives in two directories, driven through the single CLI entrypoint `pnpm cairn eval`. For workflow rules, `dev`/`holdout` discipline, and adding a new suite, read [`../docs/ops/eval-playbook.md`](../docs/ops/eval-playbook.md).

## Directory layout

- `checks/` — deterministic, non-LLM checks:
  - `checks/html-gate/` — Playwright checks for widget/HTML rendering (`pnpm cairn eval verify --suite html`).
- `suites/` — live LLM suites routed through `startCairnCliDriver` (or `runBehaviorCase`) and, for worker sandboxes, a real `connectOarMachineRunner` daemon:
  - `suites/coordinator/` — Coordinator scheduling, clarification, reflection, self-debug, and role boundaries (`--suite coordinator`; `--suite behavior` remains as a CLI input alias).
  - `suites/memory/` — 7-dimension recall, curation, and compaction over real SQLite FTS5 + services (`--suite memory`).
  - `suites/worker-tools/` — worker tool execution, honest failure, recovery, and safety sandbox (`--suite worker-tools`).
  - `suites/self-evolution/` — skill creation, reuse, rollback/lock, and restraint (`--suite self-evolution`).
  - `suites/reply-drawing/` — visual reply decision and HTML/SVG soundness (`--suite reply-drawing`, supports `doubao/*`, `claude/*`, and `codex/*`).
  - `suites/suggest-replies/` — live Coordinator quick-reply safety, language, and fact-hit benchmark observing persisted `quickReplies` (`--suite suggest-replies`).
  - `suites/connectors-mcp/` — MCP connector discovery, read-only write boundaries, 401/502 diagnostics, and secret/injection safety (`--suite connectors-mcp`).
  - `suites/delivery-and-channels/` — PR/merge gate honesty, cron automation lifecycle, and multi-channel IM inbound/safety (`--suite delivery-and-channels`).
- `baselines/` — reference scorecards (`eval/baselines/<suite>.json`).
- `harness/` — isolated server/CLI driver (`cairn-cli-driver.ts`), model CLI runners (`cli-model.ts`), and runtime isolation assertions (`trace-invariants.ts`).
- `scorers/` and `fakes/` — deterministic scoring helpers and contract-checked test doubles.
- `cli/` — `pnpm cairn eval` implementation and HTML report renderer.

Run `pnpm cairn eval list` or `pnpm cairn eval audit` for live case counts, splits, and chains.

## Common commands

```bash
pnpm cairn eval audit
pnpm cairn eval list
pnpm cairn eval cases --suite coordinator --split dev --limit 5
pnpm cairn eval verify --suite security
pnpm cairn eval verify --suite html
pnpm cairn eval run --suite deterministic
pnpm cairn eval run --suite coordinator --split dev --repeats 1 --out /tmp/coordinator.json
pnpm cairn eval run --suite memory --mode retrieval-only --split all --out /tmp/memory-l1.json
pnpm cairn eval run --suite core --out /tmp/core/summary.json --html /tmp/core/report.html
pnpm cairn eval baseline capture --run /tmp/memory.json
pnpm cairn eval compare --baseline eval/baselines/memory.json --run /tmp/memory.json
pnpm cairn eval intake --run /tmp/coordinator.json
pnpm cairn eval report --runs /tmp/coordinator.json --html /tmp/eval.html
```

Directory placement, CLI registration, real CLI routing, and real daemon execution are enforced by `scripts/gates/eval-cli-only-gate.mjs`.
Everything under `eval/` is `humanQueue.evalConfig` in `packages/shared/merge-gate-paths.json` so a change cannot rewrite its own exam.
