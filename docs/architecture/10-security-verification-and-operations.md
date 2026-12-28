# 10. Security, Formal Verification & Operations

Cairn executes real shell commands, git operations, and external tool calls on operator-owned machines. Defense in depth combines strict authentication boundaries, encrypted secret storage, TLA+ formal models, behavioral evaluation suites, and automated CI ratchets.

## Trust Boundaries & Security Controls

```mermaid
flowchart TD
  Untrusted["Untrusted Inputs (Web / Repo / MCP)"] --> Gate["8 KB Gate & Secret Redaction"]
  Gate --> Agent["Worker Harness (Isolated Worktree)"]
  Owner["Owner Auth (Loopback / Tailscale / Password)"] --> Server["apps/server (Owner-scoped SQLite)"]
  Server --> SecretBox["secretbox.key (Encrypted Storage)"]
  Server --> Mint["infra/app-token-mint (GitHub Tokens)"]
  Agent -->|"Audited per-step fetch"| SecretBox
  Agent -->|"GitReceipt + commit-bound card"| Owner
```

- **Authentication & CSRF (`SECURITY.md`, `apps/server/src/services/system/owner.ts`, `owner-password.ts`, `apps/server/src/services/machines/paired-devices.ts`)**: Distinguishes full owner authority from scoped paired-device tokens and enforces `Sec-Fetch-Site` / `Origin` checks on ambient sessions.
- **Secret isolation (`packages/shared/src/secret-redaction.ts`, `scripts/ops/security/secret-scan.mjs`, `scripts/gates/public-content-gate.mjs`)**: `secretbox.key` is never included in backups; CI scans diffs with pinned gitleaks and blocks leaking private identifiers or quota strings.
- **Option & command injection guards**: External inputs crossing into git (`apps/daemon/src/oar-git-receipt/remote-landing.ts` and `git.ts`) validate ref names strictly before invoking child processes.
- **Prompt-injection threat model**: Documented in `docs/security/agent-isolation.md` and exercised by `scripts/security/redteam-verify.mjs`.

## Formal Verification & Evaluation

| Layer | Location | What It Verifies |
|---|---|---|
| TLA+ Merge Gate | `docs/tla/merge-gate/` | Bound review head, stale verdict rejection, digest recheck, drift recovery |
| TLA+ Step Claim | `docs/tla/step-claim/` | Single executor per machine, archived never claimed, stop reaches workers |
| TLA+ Runtime Models | `docs/tla/runtime/` | Follow-up lifecycle, PTY lifecycle, browser provisioning, worktree placement, git key scope |
| Behavioral Eval Suite | `eval/README.md`, `eval/suites/coordinator/` | Coordinator/worker behaviors, wake delivery, `NEEDS_OWNER` preservation, runner offline handling |
| Integration Tests | `integration/` | End-to-end site search, `llms.txt` link resolution, cross-package flows |

## CI Quality Gates & Ratchets (`.github/workflows/ci.yml`)

| Gate Script | What It Protects |
|---|---|
| `scripts/gates/import-cycle-gate.mjs` | Zero circular imports across the monorepo (no baseline JSON) |
| `scripts/gates/file-lines-ratchet.mjs` | Advisory large-file reminder at 1200 lines (no baseline JSON) |
| `scripts/gates/type-escape-ratchet.mjs` | Prevents new unsafe type escapes (`type-escape-baseline.json`) |
| `scripts/gates/oar-boundary-gate.mjs` | Keeps `@botiverse/oar` and harness catalogs isolated in `packages/oar-runtime` |
| `scripts/gates/drizzle-drift-gate.mjs` | Blocks unmigrated schema drift in `apps/server/drizzle/` |
| `scripts/gates/public-content-gate.mjs` | Blocks quota strings, reset times, and private IDs in committed files |
| `scripts/gates/site-config-gate.test.mjs` | Keeps `site-config.json` consistent across site outputs, READMEs, and workflows |
| `scripts/geo/quality-gate.mjs` | Validates guide frontmatter, internal links, CLI subcommands, and JSON-LD |
| `scripts/ops/quality/run-s175-gates.mjs` | Runs feature inventory, simulation, and mutation coverage checks |

## Operations, Backups & Deployment

- **Landing queue (`docs/ops/landing.md`, `scripts/ops/landing/land.mjs`)**: Direct pushes to `main` are forbidden; every commit lands through the merge queue with green CI.
- **Checks on a running product (`docs/ops/production-checks.md`, `scripts/ops/verify/agent-passage.mjs`)**: Walk the main journeys on an isolated stack after a change lands, and one real model run every night.
- **Host systemd units (`infra/systemd/AGENTS.md`, `scripts/ops/deploy/install-host-units.sh`)**: Single source of truth for `deploy-build` and `eval` user units.
- **Backups (`docs/ops/database-backup.md`, `scripts/ops/deploy/backup-server-db.sh`)**: Consistent `sqlite3 .backup`, integrity check, attachment sync, bare repo bundles, and optional continuous Litestream replication (`infra/docker/litestream-config.mjs`).
- **Docs site deploy (`.github/workflows/site-deploy.yml`)**: Builds `@cairn/site` (including `pele` Mermaid SVGs) and publishes to Cloudflare Pages.

## Feedback Pipeline

- Users submit feedback explicitly from the desktop `FormSheet` (`AccountMenu`) or `cairn feedback submit`; nothing is sent on a timer, crash, or page load.
- `POST /api/feedback` (and `GET /api/feedback/:reportId`, both requiring normal server auth) persists one row per `reportId` in the SQLite `feedback_report` table before attempting delivery. This table is the single local store; there is no parallel `feedback.jsonl` mirror to drift.
- Delivery is at-least-once from the SQLite outbox (`leaseUntil` compare-and-swap lease plus bounded exponential backoff) and idempotent at the relay (`report:<reportId>` receipt plus fingerprint-level Durable Object lock, modeled in `docs/tla/runtime/FeedbackDelivery.tla`). Never tie outbox delivery to the request's `AbortSignal`, because closing a browser tab or navigating away must not lose a queued report.
- Report bodies are sanitized (secrets, cookies, `token=`/`pair=` query values, and home-directory usernames) before they are persisted or sent. Log tails are opt-out per report (`includeLogs`), capped in size and file count, and skip symlinks so a log directory entry cannot read arbitrary files outside the log folders.
- Relay v2 creates at most one open GitHub issue per normalized fingerprint (label `user-feedback`, excluded from auto-field stamping and auto-agent pickup), aggregates occurrences into a bounded stats block, and never reopens an issue a human closed. Feedback text is untrusted data: do not interpolate it into agent instructions.

## Related Decisions

- [Checks on a running product](../ops/production-checks.md)
- [Landing runbook](../ops/landing.md)
