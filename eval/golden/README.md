# Golden Real-Chain Eval Suite

Archive of Cairn's real-chain Golden 10 journeys, the 10 dogfooding follow-up chains, and the 4 UI regression checks.

## Contents

- `catalog.md` — full catalog covering the 10 Golden journeys (`G01`–`G10`), the 10 approved dogfooding chains, the 4 UI regressions, and legacy suite mapping.
- `run-golden-cli.mts` — runs `G01`–`G11` on an isolated real server and runner through the `cairn local-api` commands. `docs/ops/eval-playbook.md` says when and how.
- `dispatch-cases.mts` — the short cases `D01`–`D08`, run by the same command. `stand-ins.mts` and `stand-in-agent.mjs` are the agents that stand in for Workers.
- `check-dispatch-graders.mts` — checks the graders of the short cases without a model.

## Compacting Snapshots for the Site

Compiled viewer artifacts (`site/public/eval-viewer/`) are built during CI by `node scripts/site/build-eval-viewer.mjs site/public/eval-viewer` and are gitignored.

Session snapshots published in `site/public/eval-sessions/` are compacted and sanitized to stay under the 500 KB repository blob limit and clear `scripts/gates/public-content-gate.mjs`:

```bash
node scripts/site/compact-eval-sessions.mjs --src <raw-sessions-dir> --dest site/public/eval-sessions
```
