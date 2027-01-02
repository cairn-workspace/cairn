---
title: "10. Security, Formal Verification & Operations"
description: "Cairn executes real shell commands, git operations, and external tool calls on operator-owned machines. Defense in depth combines strict authentication bound..."
---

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

- **Authentication & CSRF (`SECURITY.md`, `apps/server/src/system/owner.ts`, `owner-password.ts`, `apps/server/src/machines/paired-devices.ts`)**: Distinguishes full owner authority from scoped paired-device tokens and enforces `Sec-Fetch-Site` / `Origin` checks on ambient sessions.
- **Secret isolation (`packages/shared/src/secret-redaction.ts`, `scripts/ops/security/secret-scan.mjs`, `scripts/gates/public-content-gate.mjs`)**: `secretbox.key` is never included in backups; CI scans diffs with pinned gitleaks and blocks leaking private identifiers or quota strings.
- **Option & command injection guards**: External inputs crossing into git (`apps/daemon/src/oar-git-receipt/remote-landing.ts` and `git.ts`) validate ref names strictly before invoking child processes.
- **Prompt-injection threat model**: Documented in `docs/security/agent-isolation.md` and exercised by `scripts/security/redteam-verify.mjs`.

## Formal Verification & Evaluation

| Layer | Location | What It Verifies |
|---|---|---|
| TLA+ Merge Gate (historical) | `docs/tla/merge-gate/` | Retired pre-OAR local landing-gate models (`"retired"` in `coverage.json`); superseded by `docs/tla/runtime/SquashAndPrMergeSettle.tla` and `merge-queue-invariants.test.mjs` |
| TLA+ Step Claim (historical) | `docs/tla/step-claim/` | Retired pre-OAR step claim/lease models (`"retired"` in `coverage.json`) |
| TLA+ Runtime Models (active) | `docs/tla/runtime/` | Follow-up lifecycle, PTY lifecycle, browser provisioning, worktree placement, git key scope |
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
| `scripts/gates/nsh-visual-evidence-gate.mjs` | Enforces real native visual evidence on `apps/nsh` UI pull requests |

## Operations, Backups & Deployment

- **Landing queue (`docs/ops/landing.md`, `scripts/ops/landing/land.mjs`)**: Direct pushes to `main` are forbidden; every commit lands through the merge queue with green CI.
- **Checks on a running product (`docs/ops/production-checks.md`, `scripts/ops/verify/agent-passage.mjs`)**: Walk the main journeys on an isolated stack after a change lands, and one real model run every night.
- **Native UI verification & worker artifact enforcement (`scripts/ops/verify/macmini-nsh-verify.mjs`, `apps/server/src/runtime/oar/worker-artifact-check.ts`, `apps/server/src/runtime/oar/verification-evidence.ts`)**: `apps/nsh` visual verification runs exclusively on the dedicated Mac mini test host inside a `/tmp` detached worktree guarded by `/tmp/cairn-qa-macmini-nsh.lock` without touching user data dirs, bundle IDs, or ports `8785`/`8790`. On worker completion, `worker-artifact-check.ts` inspects `gitReceipt.files` and HTML deliverable media content, flags `apps/nsh` UI diffs missing real screenshots/video or citing skipped native verification, and `wake-state.ts` preserves `status=warn` into the Coordinator closing instruction. Cairn Worker tasks deliver one self-contained HTML report via `attach_file` (`AnnotatedPage` under `PAGE_PREVIEW_CSP`); external fleets without `attach_file` publish to `:18931`.
- **Host systemd units (`infra/systemd/AGENTS.md`, `scripts/ops/deploy/install-host-units.sh`)**: Single source of truth for `deploy-build` and `eval` user units.
- **Backups (`docs/ops/database-backup.md`, `scripts/ops/deploy/backup-server-db.sh`)**: Consistent `sqlite3 .backup`, integrity check, attachment sync, bare repo bundles, and optional continuous Litestream replication (`infra/docker/litestream-config.mjs`).
- **Docs site deploy (`.github/workflows/site-deploy.yml`)**: Builds `@cairn/site` (including `pele` Mermaid SVGs) and publishes to Cloudflare Pages. The evaluation library and JSON download share a build-time projection of development cases from `eval/suites/`. Keep holdout cases and internal run reports out of public builds. The site can embed Stable metadata. It resolves Canary downloads against the live release because rolling assets expire between site deployments. The download controller keeps the selected channel consistent across platform detection, installation help and retry.

## Feedback Pipeline

- Users submit feedback explicitly from the desktop `FormSheet` (`AccountMenu`) or `cairn feedback submit`; nothing is sent on a timer, crash, or page load.
- `POST /api/feedback` (and `GET /api/feedback/:reportId`, both requiring normal server auth) persists one row per `reportId` in the SQLite `feedback_report` table before attempting delivery. This table is the single local store; there is no parallel `feedback.jsonl` mirror to drift.
- Delivery is at-least-once from the SQLite outbox (`leaseUntil` compare-and-swap lease plus bounded exponential backoff) and idempotent at the relay (`report:<reportId>` receipt plus fingerprint-level Durable Object lock, modeled in `docs/tla/runtime/FeedbackDelivery.tla`). Never tie outbox delivery to the request's `AbortSignal`, because closing a browser tab or navigating away must not lose a queued report.
- Report bodies are sanitized (secrets, cookies, `token=`/`pair=` query values, and home-directory usernames) before they are persisted or sent. Log tails are opt-out per report (`includeLogs`), capped in size and file count, and skip symlinks so a log directory entry cannot read arbitrary files outside the log folders. When a desktop client supplies optional `clientContext` (`platform`, `arch`, `appVersion`, `osVersion`, `channel`) and optional `clientLogs` on `POST /api/feedback`, the server populates `context.platform`, `context.arch`, and `context.appVersion` from `clientContext` (keeping `context.node` as the server runtime), re-sanitizes `clientLogs` server-side within the 16,000-character bound (prepending non-fingerprinted `osVersion`/`channel` metadata in the log header when present), and never falls back to server log files; legacy callers omitting `clientContext` (such as `cairn feedback submit`) preserve server-side `process.platform`/`process.arch` and local server diagnostics collection.
- Relay v2 creates at most one open GitHub issue per normalized fingerprint (label `user-feedback`, excluded from auto-field stamping and auto-agent pickup) and aggregates occurrences into a bounded stats block. For closed issues, recurrence honors GitHub `state_reason`: issues closed as `not_planned` or `duplicate` are never reopened, commented on, or re-counted (returning HTTP `200` with `aggregate: 'ignored-closed'` so the server outbox marks delivery sent), while issues closed as `completed` (or with `state_reason` null/unset) reopen once with the `regression` label and a recurrence comment. Feedback text is untrusted data: do not interpolate it into agent instructions.
- Rejected deliveries (`HTTP 422`) also carry a structured machine-readable `code` (`payload_too_large` for HTTP 413 / oversized body, `delivery_failed` when bounded retries are exhausted, otherwise `rejected`) so the desktop client renders short localized single-line messages and never shows raw English strings such as `relay rejected report (HTTP ...)`; internal `lastError` details stay in `GET /api/feedback/:reportId` for diagnostics. The desktop client also probes `feedback.status(reportId)` after network/timeout/5xx failures so a report already persisted in the outbox is surfaced as queued or sent instead of a false error.
- Client layout stability (`FeedbackSheet`): the error row slot (`feedback-error`) reserves a fixed height and the text area (`feedback-body-input` wrapper) keeps a fixed height, so switching between idle, sending spinner (inside the `提交` button, no extra banner), settled (`✓ 反馈已送达` + `查看 GitHub Issue` + `完成`), and inline error states never shifts the action buttons (`confirmY` and `confirmW` stay byte-identical, measured 0px delta). Retry reuses the same `reportId` after failure so the server outbox/relay dedupe by report id, and `privacyNote` / subtitle hints are omitted from the form footer and switch.
- Feedback Relay authenticates upstream GitHub calls as the bot GitHub App (`<app-slug>[bot]`) whenever `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` Worker secrets are set (`GITHUB_APP_INSTALLATION_ID` optional): it signs an RS256 App JWT with WebCrypto (accepting GitHub's PKCS#1 PEM or PKCS#8 PEM and single-line `\n`-escaped keys), mints least-privilege installation access tokens (`issues: write` scoped to the feedback repo), caches and coalesces token minting in memory until 5 minutes before expiry, and never silently falls back to a personal PAT when App credentials are configured. Only when App secrets are absent does it fall back to `GITHUB_TOKEN`. `The feedback bot App is `cairn-feedback-bot` (App ID `6435038`), owned by `@cairn-workspace`, private, with only `issues: write` + `metadata: read` and installed solely on `cairn-workspace/cairn` (installation auto-discovered via `GET /repos/{repo}/installation`, or `GITHUB_APP_INSTALLATION_ID` when set). `.github/workflows/relay-deploy.yml` syncs GitHub Actions repository secrets `FEEDBACK_GITHUB_APP_ID` and `FEEDBACK_GITHUB_APP_PRIVATE_KEY` into Worker secrets `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` on deploy — Actions secrets must use the `FEEDBACK_GITHUB_APP_*` names because GitHub reserves the `GITHUB_` prefix and rejects custom Actions secrets starting with `GITHUB_` (HTTP 422). The workflow fails closed (non-zero exit) when either repository secret is empty instead of silently keeping token auth, and post-deploy verification requires `/health` to report both `report-id-idempotency` and `"issueAuthor":"github-app"`; `GET /health` reports non-sensitive `issueAuthor` (`github-app` or `token`).

## Related Decisions

- [Checks on a running product](https://github.com/cairn-workspace/cairn/blob/main/docs/ops/production-checks.md)
- [Landing runbook](https://github.com/cairn-workspace/cairn/blob/main/docs/ops/landing.md)
