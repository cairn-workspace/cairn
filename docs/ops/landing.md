# Tested-SHA landing

Every change reaches `main` through GitHub's native merge queue. The `green-main` ruleset refuses a direct push to `main` (`Changes must be made through the merge queue`), requires the single `check` context, blocks deletion and non-fast-forward pushes, and allows only Repository Admins to bypass through a pull request (`bypass_mode: "pull_request"`) for owner-authorized emergencies. Direct pushes to `main` remain blocked. The queue's `ci` run is the one full run and the only tested-SHA gate: nothing runs the full suite before the queue, and `.github/workflows/main-safety-net.yml` runs lint, typecheck, build, and core static gates on every push to `main`.

## Normal path

1. Work in a lane worktree and run the focused tests for what you changed (`pnpm exec biome check <paths>`, one test file at a time).
2. Run `node scripts/ops/landing/land.mjs`. It fetches `origin/main`, rebases merge commits out so `main` stays linear, stamps missing lane trailers, refuses commits that change no files, rebases onto `origin/main` (a conflict aborts and says to rebase in the lane), runs the secret scan and `revert-guard.mjs`, pushes `HEAD` to a `land/<sha>` branch and opens a pull request from it (title = first commit subject, body = the commit messages plus the Claude Code footer). It runs `gh pr merge --auto --squash` and polls until GitHub reports `MERGED`, then prints the merge commit on `main` and deletes the `land/<sha>` branch. The squash message is the commit messages, so trailers survive.
3. On the pull request `ci` runs `verify-core` and `vitest-light` (about four minutes), plus `ops-tests` when the change touches a file those tests read and `native-client` (`nsh check`, the headless `apps/nsh` tests and a new user's first ten minutes on a real empty server) when the change touches `apps/nsh/`, `packages/shared/` or the workflow, and reports `check`, so the pull request can enter the queue. The queue then runs the full suite (ops tests, vitest light and integration, browser/e2e, pack-smoke) on the exact SHA that becomes `main`. `changes` classifies a queue run by everything between `main` and that SHA, because a green run also lands the entries queued ahead of it. The native Rust build comes from the cache `nsh-cache.yml` saves on `main`.

A pull request that leaves the merge queue (a failed check or a conflict with `main`), or that conflicts with `main` before it gets there, makes `land.mjs` exit 1 with the pull request link; read why, fix it in the lane, run `land.mjs` again. A flaky queue run is retried by running `land.mjs` again, never by adding an empty commit (empty commits are refused). Never force-push or bypass the ruleset. Landing never pushes `main` itself.

### Emergency bypass

Repository Admins may merge an urgent pull request directly (`gh pr merge <n> --admin` or **Merge without waiting**) when the owner explicitly authorizes that exact pull request. Direct `git push origin main` stays blocked by `bypass_mode: "pull_request"`. After any bypassed merge, verify `.github/workflows/main-safety-net.yml` passes on `main`.

Keep a pull request that waits for an answer (owner review, a real-model test) as a draft, and say in its body what it waits for: GitHub refuses to merge a draft. If it is already open for review, run `gh pr merge <n> --disable-auto`, then `gh pr ready <n> --undo`, and check both with `gh pr view <n> --json state,isDraft,autoMergeRequest`. Only its author marks it ready, once the answer is there.

## When a pull request fails

1. Read the log: `gh run view --job <job-id> --log-failed`. After a queue drop, take the failed job of the `merge_group` run whose branch names your pull request; the cause can be a pull request ahead of yours.
2. Your change is wrong: fix the cause. The check is wrong: fix the check and add the real case to its test. Neither: open an issue with the test's name, the error line and the log link, and rerun once (`gh run rerun <id> --failed`). A second failure means you fix it before you go on.
3. Add the guard in the same pull request. Take the first that can stop this kind of mistake: code that cannot make it, then a check on the pull request, then a rewrite of the sentence in `AGENTS.md` or this file that led to it. Prove a check on the real case with `node scripts/testing/red-on-parent.mjs -- <test cmd>`.
4. Name the cause and the guard in the description.

## Splitting a large issue

Decide the split before the first edit, from the issue and the code it touches.

1. Give each PR one purpose that leaves `main` working when it lands alone. A change through several layers usually splits as runner, then server, then client; the client lands last, so users never see half a feature.
2. Split when the hand-written change (without tests, snapshots, migration metadata and generated files) will pass about 400 lines or cross two of `apps/daemon`, `apps/server` and `apps/nsh`. Keep it whole when a part cannot work or be checked alone, and say why in the PR.
3. Choose by what the parts are. A part that ships by itself and needs its own priority is a sub-issue (`gh issue create --parent <n>`), with its own type and Priority; GitHub shows the progress on the parent; close the parent after its last sub-issue. When one issue cannot start before another is done, set "blocked by" on it (`gh issue edit <n> --add-blocked-by <other>`); the scripts that pick work skip it until then. Steps of one piece of work stay in one issue: list its PRs there as a checklist in landing order and tick each when it lands. Every PR says `Refs #<n>` and lands with `--refs-only`; the last one says `Closes #<n>`.
4. Serialize PRs that touch overlapping files or routes with explicit `dependsOn` ordering in the issue checklist and dispatch queue so each dependent PR starts from `origin/main` after its prerequisite lands; file-disjoint PRs may run in parallel.
5. Use a stack only when the next PR needs one that is still waiting for the owner. Base its branch and its draft PR on the lower branch, and move it to `main` once the lower PR has landed.

Example, the checklist in an issue that adds "try the web app a task made":

```markdown
- [ ] PR 1 (runner): start, stop and watch the app; nothing calls it yet
- [ ] PR 2 (server): keep its state and offer the routes, checked with the `cairn` CLI
- [ ] PR 3 (client): the card and the tab; closes this issue
```

## Which issues an agent may start by itself

The label `ready-for-agent` means the owner has agreed to the work and the issue says what to build. Priority only says how soon.

| Issue | Who may start it |
|---|---|
| Type Bug: something that worked is broken, CI included | Any agent, at once |
| Type Feature or Task: a new feature, a change in behaviour, look or prompt text | An agent only when it carries `ready-for-agent`; otherwise it waits for the owner |

- An agent may open an issue with an idea using `node scripts/ops/landing/issue-create.mjs --type <Bug|Feature|Task> --priority <P0|P1|P2|P3> --title "..."`. Missing native `Type` or `Priority` causes `scripts/gates/issue-fields-gate.mjs` to keep the issue open with a `<!-- issue-fields-gate -->` reminder comment until both are set (only `cairn-feedback-bot[bot]` `user-feedback` issues without `ready-for-agent` are exempt). Add `ready-for-agent` only after the owner says yes to that issue, and say so in a comment.
- A change people see needs its design agreed first: put the picture or the preview on the issue, then ask.
- A bug whose fix changes what the product does on purpose is a Feature.

## Closing issues

- **Single-PR issue**: put `Closes #<n>` (or `Fixes #<n>`) in the commit body, or pass `node scripts/ops/landing/land.mjs --closes <n>`; `land.mjs` copies commit messages (and any `--closes` lines) into the pull request body so GitHub closes the issue on merge to `main`.
- **Multi-PR or parent issue**: use `Refs #<n>` on intermediate PRs and `Closes #<n>` on the final PR that finishes the code. `land.mjs` refuses unacknowledged `Refs`-only branches before pushing: pass `--refs-only` (or add a `Partial-Issue: #<n>` trailer) when intentionally keeping the issue open, or pass `--closes <n>` when the branch completes it.
- **Code merged, manual real-device acceptance remaining**: move the remaining manual checks into the unified acceptance checklist (`#6404`) and close the original implementation issue so automated sweeps do not re-dispatch finished code.

## Cairn task commits

`ship-cairn-task.mjs` refuses, before any gate runs, a task commit whose author is not an allowed identity (`packages/shared/commit-identity.json`, e.g. `<name> <cairn@localhost>`) or whose subject is a protocol header such as `[Forwarded verbatim from the owner]`. Where the task title (`CAIRN_TASK_TITLE`) and identity (`GIT_AUTHOR_*`) are in the worker env and the branch is linear, the script first rewrites such commits itself in the task worktree (it never pushes the task branch); otherwise it refuses and names each commit. It then runs the quality gates through `integrate-slice.mjs`, which records them in `gate-checks.json` and lands through `land.mjs`.

## Pull requests

Pull requests (`qa-fix/*` and the landing pull request) merge under `green-main` with `strict_required_status_checks_policy: true` and `check` required. On `pull_request` only `verify-core`, `vitest-light`, `ops-tests`, `native-client`, `tla-tlc` and `cross-os` (path-filtered to their inputs) run; every other job is skipped there and runs on `merge_group`. `qa-fix/*` pull requests therefore carry those jobs only until their batch pull request enters the queue.

## CI evidence for main

A SHA on `main` is tested when `ci` has a completed `success` `merge_group` run on that exact SHA with the required `check` green (`gh-readonly-queue/main/...` branch). `scripts/ops/landing/github-ci-evidence.mjs` and `scripts/ops/release/release-gate.mjs` (releases) both read that run and refuse a SHA without it. There is no `main-guard`: a red `main` cannot happen through the queue, so there is no post-merge run to rerun or revert. The workflows that run after a merge or on a schedule can still turn red: `.github/workflows/main-red.yml` keeps one open issue per red workflow (label `main-red`, plus `p0`, `p1` or `p2`, one level higher after three days red) with its first failing commit and error lines, and closes it when the workflow is green. The whole-repo count and limit gates (type-escape, file-lines, import-cycle, unicode-text, OAR boundary, migration-main) run inside `verify-core` and re-run on the queue's SHA, which already includes everything merged ahead of it.

## Releases

Desktop and runner release automation selects only green `main` SHAs. Release workflows are downstream consumers of the queue's evidence. See the workflow files and `docs/ops/desktop-signing.md` for release-specific operations.
