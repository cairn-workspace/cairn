# Golden Real-Chain Eval Suite

Archive of Cairn's real-chain Golden 10 journeys, the 10 dogfooding follow-up chains, and the 4 UI regression checks.

## Contents

- `catalog.md` — full catalog covering the 10 Golden journeys (`G01`–`G10`), the 10 approved dogfooding chains, the 4 UI regressions, and legacy suite mapping.
- `run-golden-cli.mts` — pure Cairn CLI (`local-api`) + isolated real server + real daemon runner for `G01`–`G10`.
  - Uses repo-relative paths by default (`EVAL_REPO_DIR` / `EVAL_OUT_PATH` / `EVAL_SESSIONS_DIR` can override).
  - Never overwrites clean snapshots on HTTP 429 quota exhaustion.
  - Supports `FREE_ACCOUNT_VENDOR` routing and scans all 4 coordinator stream directories.

## Compacting Snapshots for the Site

Compiled viewer artifacts (`site/public/eval-viewer/`) are built during CI by `node scripts/site/build-eval-viewer.mjs site/public/eval-viewer` and are gitignored.

Session snapshots published in `site/public/eval-sessions/` are compacted and sanitized to stay under the 500 KB repository blob limit and clear `scripts/gates/public-content-gate.mjs`:

```bash
node scripts/site/compact-eval-sessions.mjs --src <raw-sessions-dir> --dest site/public/eval-sessions
```
