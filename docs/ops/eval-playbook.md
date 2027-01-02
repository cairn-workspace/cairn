# Eval playbook

The eval is `eval/golden/run-golden-cli.mts`: eleven journeys (`G01` to `G11`), each on its own real server, runner and SQLite database, driven through the `cairn local-api` commands with a real model. Next to them are twelve short cases (`D01` to `D12`, in `dispatch-cases.mts`): one owner message each, sent into a prepared state the Coordinator got wrong before. Only the Coordinator uses a model there; every Worker is a stand-in.

## When

Run the journeys a change can affect before landing it, and all of them before a stable release.

| Change | Journeys |
|---|---|
| Coordinator prompt or tools | all, D01–D12 first |
| Dispatch, runners, accounts | G01 G02 G08 G10 G11 D01 D02 D04 D05 D06 D07 D08 D09 D10 D11 D12 |
| Merge and landing | G03 G07 |
| Schedules | G04 |
| Memory | G05 |
| Drawings and components in a reply | G06 G08 D03 |
| Worker and helper prompts | G07 G10 |
| Connectors and approvals | G09 |

## Run

```bash
TMPDIR=~/golden-tmp EVAL_REPEATS=3 EVAL_OUT_PATH=~/golden/after.json pnpm exec tsx eval/golden/run-golden-cli.mts G03 G07
```

- **Model**: `gemini-3.5-flash-lite` on the free plan of the Gemini API, unless `EVAL_PROVIDER` and `EVAL_MODEL` name another. The key is in `~/.config/cairn-eval/gemini.key`, which only its owner can read. Cases run one at a time with half a minute between them, because the plan counts by the minute; `gemini-helium` and `gemini-3.6-flash` hit `You exceeded your current quota` within one case. Google may use what the free plan is sent, so send the cases of this repository only.
- **Judge**: `eval/golden/judge.mts` asks `gemini-decision-2` three yes-or-no questions about each reply: does it answer, is every claim of finished work backed by a tool call, is it free of filler. The probabilities are in `judged` of the result. They show where to read, and never decide pass or fail. After a change to a question, run `pnpm exec tsx eval/golden/check-judge.mts`, which plays replies with a known verdict, and add the reply that the judge got wrong.
- **Other free models**: use the same one before and after. `opencode models | grep free` lists them. All of them share one allowance, which about 25 journeys use up; a turn then ends with `Free usage limit reached`. The signed-in Doubao CLI is the other choice (`EVAL_PROVIDER=acp:doubao EVAL_MODEL=person-deepseek-v4-1-flash-261017`); it draws on the owner's monthly allowance, so run single journeys there and ask before a full round. when that is used up Doubao gives no error: a model without tools answers, asks for the content of a file instead of reading it, and the run ends with `answered without any tools`. D01, D02 and D11 put a stand-in in place of Doubao, so they cannot run on it. D06 needs a model that sees pictures.
- **Another free source**: the Kilo gateway (`https://api.kilo.ai/api/gateway`, OpenAI-compatible) serves free models that call tools, such as `upstage/solar-mini-4-5-free`, without sign-in. Name it as a provider in `OPENCODE_CONFIG_CONTENT` and run with `EVAL_PROVIDER=opencode`. Its allowance is counted by address and hour; `PROMOTION_MODEL_LIMIT_REACHED` means wait. Some of its models keep what they are sent, so send the synthetic cases only. Run one model at a time. Read the terms of a source first: Freebuff, which is paid by advertisements, forbids scripts.
- **Accounts**: the runner gets its own empty `HOME` with a link to the sign-in of the chosen provider only, and no API keys from your shell, so a helper cannot start on another account. For a provider other than `opencode`, `codebuddy` or `acp:doubao`, name its sign-in folders in `EVAL_HOME_LINKS` (comma-separated, relative to `HOME`).
- **Snapshots** hold the name of the signed-in account. Compact them with `scripts/site/compact-eval-sessions.mjs` before publishing.
- **Disk**: a runner refuses work with less than 5 GB free, so the run stops at once when `TMPDIR` is short of space.
- **Load**: `EVAL_CONCURRENCY` is 1 with the default model and 2 with another. Each journey starts several processes.
- **Result**: the exit code is 1 unless every selected journey passed every repeat. `runs` in the result file lists each repeat.

## Read a failure

1. `error`, or a turn with `lastTurnError`, is a broken run. Fix the cause and run it again; it says nothing about the product.
2. Read the snapshot of the conversation in `EVAL_SESSIONS_DIR`, then decide which of three it is: the product, the prompt, or the check.
3. Product: fix it with a test that fails on the parent. Prompt: follow `docs/ops/prompts.md`. Check: make it read the outcome.

## Write a check

- Read the outcome from the database, the repository or the recorded requests. Match reply text only when the reply is the outcome.
- A step that was not exercised fails its check.
- Short case: say in `source` when the failure happened and which words and states are the original ones. In `check-dispatch-graders.mts`, play it once right and at least twice wrong, the real failure first; `pnpm exec tsx eval/golden/check-dispatch-graders.mts D01` runs that without a model.
- Keep the words of a journey out of production code and prompts.
- Changes under `eval/` need the owner's `approved` label (`scripts/gates/prompt-approval-gate.mjs`).
