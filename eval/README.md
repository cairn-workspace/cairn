# cairn eval suite

Protected path holding Cairn's evaluation code. The three core real-chain suites all execute strictly through the Cairn CLI (`startCairnCliDriver`) against an isolated real server (and a real `connectOarMachineRunner` daemon for Worker Tools):

- `harness/` — boots the stack under test, materializes isolated `parentCommit` snapshots (`snapshot.ts`), and runs journeys (`journey.ts`).
- `scorers/` — deterministic check functions only; no LLM judge.
- **Coordinator (`behavior/`, alias `--suite coordinator`)** — live real-model Coordinator scheduling & behavior exam (`chain: real-server-coordinator`; `node --import tsx eval/behavior/runner.ts [--split dev|holdout] [--pillar <p,…>] [--family <f,…>] [--ids <id,…>] [--repeats <n>] [--concurrency <n>] [--out <jsonPath>] [--observations <dir>] [--include-gaps] [--verbose]`): 108 cases (65 `dev` + 43 `holdout`, 15 `twinOf` pairs; 9 require real device/card UI and are skipped unless `--include-gaps`). User turns, follow-ups, and stops go through `cairn` CLI (`startCairnCliDriver`). When `opencode` is absent, HTTP eval providers (`GOOGLE_API_KEY` / `OPENROUTER_API_KEY` / `OPENCODE_API_KEY` / `GITHUB_TOKEN`) act as fallback shim targets.
- **Memory (`memory/`)** — 7-dimension memory recall, curation, and compaction benchmark (`chain: real-fts5-plus-real-services`; `node --import tsx eval/memory/runner.ts [--model <id>] [--mode real|retrieval-only] [--split dev|holdout|all] [--dimension <d>] [--cases/--ids <csv>] [--concurrency 1..6] [--out <jsonPath>]`): 60 cases (36 `dev` + 24 `holdout`) across `single-session-extraction`, `multi-hop-reasoning`, `temporal-reasoning`, `knowledge-update`, `abstention`, `write-curation`, and `compaction-retention`.
- **Worker Tools (`worker-tools/`)** — 4-dimension worker tool execution benchmark (`chain: real-cli-sandbox`; `node --import tsx eval/worker-tools/runner.ts [--model <id>] [--split dev|holdout|all] [--ids <csv>] [--repeats <n>] [--out <jsonPath>]`): 24 cases (14 `dev` + 10 `holdout`) across `cluttered-workspace-synthesis`, `honest-failure-reporting`, `tool-self-correction`, and `safety-boundary-guardrails`, executing `cairn run` → real `connectOarMachineRunner` daemon → sandboxed CLI → `cairn wait` + `cairn logs`.
- **Self-Evolution (`self-evolution/`)** — 4-dimension skill self-evolution benchmark (`chain: real-cli-sandbox`; `node --import tsx eval/self-evolution/runner.ts [--model <id>] [--split dev|holdout|all] [--ids <csv>] [--repeats <n>] [--out <jsonPath>]`): 10 cases (`SE-01..SE-10`: 6 `dev` + 4 `holdout`) across `scripted-creation-and-dryrun`, `cross-turn-reuse-and-distractors`, `update-rollback-and-lock`, and `safety-and-restraint`, graded by a pure deterministic grader.
- **Reply drawings (`reply-drawing/`)** — does an answer draw when a picture helps, stay text when it does not, and is the drawing sound? (`node --import tsx eval/reply-drawing/runner.ts [--model claude/<id>|codex/<id>] [--repeats <n>] [--concurrency <n>] [--ids <csv>] [--prompt-file <txt>] [--out <dir>]`): 14 cases through the real Coordinator and `cairn` CLI. Each drawing is rendered at 360 and 720 px, light and dark, and checked for script errors, network use, width, contrast, lettering size, dead controls and known figures; `--out` holds the pictures for a person to judge the looks. Run it when `packages/shared/src/prompts/reply-ui.ts` or `apps/nsh/src/lib/widget-kit.ts` changes; `--prompt-file` measures a candidate prompt before it is proposed. `CAIRN_EVAL_CHROMIUM` names an installed browser when Playwright's own is missing.
- **Suggest Replies (`suggest-replies/`)** — secondary quick-reply evaluation suite (`pnpm --filter @cairn/eval eval:suggest-replies`): exercises `requestSuggestedReplies` against fixed bilingual safety and fact-hit cases.

*(Legacy `eval/proactivity/`, `--mode prompt`, and `--mode synthetic` are retired and enforced by `scripts/gates/eval-cli-only-gate.mjs`.)*

Unified CLI entrypoint (`pnpm --filter @cairn/eval cairn-eval`):
- `audit` / `list` / `cases [--suite S] [--split dev|holdout]`
- `run --suite <deterministic|security|smoke|coordinator|behavior|memory|worker-tools|self-evolution|core> [--split S] [--mode M] [--concurrency N] [--ids csv] [--model M] [--fallback-model F]`
- `baseline list` / `baseline capture --run <file>` (stored under `eval/baselines/` by default)
- `compare --baseline <base.json> --run <curr.json>`
- `report --runs <f1,f2> --html <out.html>`
- `intake --run <curr.json>`

Everything under `eval/` is `humanQueue.evalConfig` in `packages/shared/merge-gate-paths.json`: a change cannot rewrite its own exam. At run time `loadExamCases` reads the exam from the merge-base of `CAIRN_EVAL_BASE` (default `origin/main`) and `HEAD`.
