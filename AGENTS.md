# Cairn

One always-on control plane (`apps/server`), outbound-only runners (`apps/daemon`, `packages/oar-runtime`), and native client (`apps/nsh`).

## Collaboration & Product Policies

- **Fresh base**: run `git fetch origin main` and read `AGENTS.md` and linked docs from `origin/main` before every task.
- **Automated invariants**: code, UI, boundary, and topology rules are enforced by CI gates with self-explaining remediation errors; run `node scripts/gates/list-gate-invariants.mjs` to inspect all active gates, and read `ARCHITECTURE.md`, `docs/ops/verification-3-layer.md`, and `docs/README.md` for architecture and 3-layer verification.
- **Issues & approval**: track non-trivial work in a GitHub issue (`node scripts/ops/landing/issue-create.mjs`) before coding; start a Feature or Task autonomously only when it carries `ready-for-agent`. Ask the owner before changing shared controls (labels, rulesets, queues) or core architecture.
- **Split & claim**: split multi-PR work into ordered sub-issues or checklist slices; claim manual work with a Draft PR (`Refs #<issue>`).
- **Isolated worktrees & landing**: work in an isolated worktree, stage explicit paths, commit as `xiechimon <157263579+xiechimon@users.noreply.github.com>`, and land via `node scripts/ops/landing/land.mjs` (never push directly to `main` or pass `--admin` without explicit owner approval). Landing/workflow edits must pass `node --test scripts/ops/landing/merge-queue-invariants.test.mjs` (`docs/ops/ci-playbook.md`, `docs/ops/landing.md`).
- **Protected surfaces**: prompts, `.github/workflows/`, composer lock files, and architecture contract SSOT files require the owner's `approved` label (`docs/ops/prompts.md`).
- **Single path & root-cause fixes**: retire replaced code in the same PR; on CI or queue failure, fix the root cause and add a regression guard that fails on parent. List the test of a bug the owner reported in `scripts/gates/regression-locks.json`; from then on a PR that edits or deletes it needs the `approved` label (`scripts/gates/prompt-approval-gate.mjs`).
- **Public text & secrets**: write public issues, PRs, comments, and commits for a reader with only this repo (media in `cairn-evidence`, never private URLs or host paths). Keep secrets on the server or approved secret channels.
- **Prompt & doc voice**: model prompts are English and answer in the user's language; docs use short, plain, second-person sentences stating what is true now and what to do. Update the owning `docs/architecture/<N>-*.md` in place when architecture changes.
- **Verification hosts**: run backend tests/builds on the Linux build host and native `apps/nsh` tests/screenshots/recordings on the dedicated Mac mini host (`node scripts/ops/verify/macmini-nsh-verify.mjs`).
- **Judgment & replies**: judge every design from the user's seat, ask the owner when real model access is missing, and reply to the owner in Chinese with clear before/after scenarios.
