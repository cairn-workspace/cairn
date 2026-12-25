# cairn eval suite

Protected path holding Cairn's evaluation code. The weekly self-use acceptance suite and code-exam harvester were retired for redesign; the suites below remain active.

- `harness/` — boots the stack under test, materializes isolated `parentCommit` snapshots (`snapshot.ts`), and runs journeys (`journey.ts`).
- `scorers/` — deterministic check functions only; no LLM judge.
- `behavior/` — live real-model Coordinator behavior exam (`chain: real-server-coordinator`; `node --import tsx eval/behavior/runner.ts [--split dev|holdout] [--pillar <p,…>] [--family <f,…>] [--ids <id,…>] [--repeats <n>] [--concurrency <n>] [--out <jsonPath>] [--observations <dir>] [--include-gaps] [--verbose]`, model from `CAIRN_BEHAVIOR_MODEL`, 3 repeats by default): `cases.json` holds 108 cases (65 `dev` + 43 `holdout`, 15 `twinOf` pairs) across five pillars (clarify, direct-pass, reflect, self-debug, role-boundary), including 3 alert/restraint mirror pairs migrated from retired `proactivity/` onto real `schedule_reflect` triggers. User turns, follow-ups, and stops go through `cairn` CLI (`startCairnCliDriver`).
- `suggest-replies/` — live real-model quick-reply evaluation suite (`pnpm --filter @cairn/eval eval:suggest-replies`, or `node --import tsx eval/suggest-replies/run.ts [--model <id>] [--reps <n>] [--out <jsonPath>] [--compare <baseJson>]`): exercises `requestSuggestedReplies` against fixed bilingual tool-filtering, fact-hit, latency, and destructive-confirm safety cases without LLM-as-judge.
- `memory/` — 7-dimension memory benchmark (`chain: real-fts5-plus-real-services`; `node --import tsx eval/memory/runner.ts [--model <id>] [--dimension <d>] [--out <jsonPath>]`): 60 cases loaded via `loadMemoryCases()` (`eval/memory/datasets/index.ts`) across `single-session-extraction`, `multi-hop-reasoning`, `temporal-reasoning`, `knowledge-update`, `abstention`, `write-curation`, and `compaction-retention`, scoring Recall@K, MRR, stale-fact rejection, curation, and honest abstention.
- `worker-tools/` — 4-dimension worker tool execution benchmark (`chain: real-cli-sandbox`; `node --import tsx eval/worker-tools/runner.ts [--model <id>] [--split dev|holdout|all] [--repeats <n>] [--out <jsonPath>]`): 24 cases (14 `dev` + 10 `holdout`) across `cluttered-workspace-synthesis`, `honest-failure-reporting`, `tool-self-correction`, and `safety-boundary-guardrails`, scoring disk outcomes, tool trajectories, `pass@k`, and `pass^k`.
- `worker-tools/` — live real-model worker tool execution eval (`chain: real-cli-sandbox`; via `cairn run` → real `connectOarMachineRunner` daemon → sandboxed `doubao` CLI → `cairn wait` + `cairn logs`).
- `suggest-replies/` — deterministic suggested-reply safety & pattern benchmark.

*(Legacy `eval/proactivity/`, `--mode prompt`, and `--mode synthetic` are retired and blocked by `scripts/gates/eval-cli-only-gate.mjs`.)*

Real-chain vs synthetic-prompt classification (also surfaced as `mode` and `chain` in `cairn eval list` and `cairn eval audit`):
- `real-server-coordinator`: `behavior`, `smoke`
- `real-fts5-plus-real-services`: `memory`
- `real-cli-sandbox`: `worker-tools`
- `synthetic-prompt` (`mode: live-synthetic-prompt`): `proactivity` (legacy-synthetic comparison harness)

Everything under `eval/` is `humanQueue.evalConfig` in `packages/shared/merge-gate-paths.json`: a change cannot rewrite its own exam. At run time `loadExamCases` reads the exam from the merge-base of `CAIRN_EVAL_BASE` (default `origin/main`) and `HEAD`.

- `cli/` — unified CLI entrypoint (`pnpm --filter @cairn/eval cairn-eval <audit|list|run|baseline|compare|report|verify>`), aggregating existing suites, split (`dev`/`holdout`) reporting, baseline capture, and regression comparison.
