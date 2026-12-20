# Tested-SHA landing

Every change reaches `main` through GitHub's native merge queue; the `green-main` ruleset refuses a direct push to `main` (`Changes must be made through the merge queue`), requires the single `check` context, blocks deletion and non-fast-forward pushes, and names no bypass actor. Each lane proves an exact head green, then `scripts/ops/landing/push-queue.mjs` opens a pull request for that head, turns on auto-merge and waits until GitHub reports it `MERGED`, which gives the SHA on `main`.

## Normal path

1. Work in a lane worktree and rebase onto current `origin/main`.
2. Run `node scripts/ops/landing/preflight.mjs --wait`. Preflight proves the lane head through the preflight branch/checks and must pass before landing. To check or stop your own preflight run, use `node scripts/ops/landing/preflight.mjs --status` / `--cancel`; they act only on this worktree.
3. Run `node scripts/ops/landing/push-queue.mjs --wait`. The script stamps missing lane trailers, fetches `origin/main`, refuses or rebases stale heads, verifies exact-SHA or patch-equivalent green evidence, and pushes `HEAD` to a `land/<sha>` branch, opens a pull request from it (title = first commit subject, body = the commit messages plus the Claude Code footer), runs `gh pr merge --auto --squash` and polls the pull request until it is `MERGED`. The squash message is the commit messages, so trailers survive. It prints the merge commit on `main`, deletes the `land/<sha>` branch and, once the head is on `main`, this worktree's `preflight/<lane>` branch; a lane that is red or not yet landed keeps its branch, which is how the preflight overlap check sees lanes in flight.
4. Watch the resulting `ci` run on `main`.
5. Verify production read-only: `node scripts/ops/verify/agent-passage.mjs health --target prod --expect-sha <merge commit> --wait-deploy`.

A pull request that leaves the merge queue (a failed check or a conflict with `main`) makes `push-queue` exit 1 with the pull request link; read why, fix it in the lane, run preflight again, then push-queue again. Landing never pushes `main` itself.

A flaky red preflight is rerun by running `node scripts/ops/landing/preflight.mjs --wait` again on the same head: it reruns the failed jobs of that SHA's existing ci run instead of pushing, and `push-queue` refuses any commit that changes no files, so never add an empty "rerun" commit.

`preflight` and `push-queue` rebase any merge commit out of the range above `origin/main` before judging or landing a head, so `main` stays linear; if that rebase conflicts they refuse and say to rebase in the lane.

A rebase conflict aborts the landing attempt. Resolve it in the lane, rerun preflight, then run push-queue again. Never use force-push or bypass the ruleset.

## Cairn task commits

`ship-cairn-task.mjs` refuses, before any gate runs, a task commit whose author is not an allowed identity (`packages/shared/commit-identity.json`, e.g. `<name> <cairn@localhost>`) or whose subject is a protocol header such as `[Forwarded verbatim from the owner]`. Where the task title (`CAIRN_TASK_TITLE`) and identity (`GIT_AUTHOR_*`) are in the worker env and the branch is linear, the script first rewrites such commits itself in the task worktree (it never pushes the task branch); otherwise it refuses and names each commit.

## Verdicts bind to their base

A preflight verdict belongs to the base it ran on, as in GitHub merge queue and bors, where a result is only for the candidate merged onto the base it was staged on. Nothing refuses mid-run because `origin/main` moved. Staleness is handled once before the pull request is opened: `push-queue` rebases onto current `origin/main`; after that the merge queue re-tests the pull request on top of `main`; if `scripts/ops/**` changed between the tested base and main it continues with the rebased `push-queue.mjs` and adds `ops-landing-tests` to the whole-repo gates run on the rebased head before any reuse.

## Pull requests

Pull requests (`qa-fix/*`) merge under `green-main` with `strict_required_status_checks_policy: true` (PRs must be up-to-date with `main` before merging) and `check` required. `ci` triggers on `opened`, `synchronize`, `reopened`, and `ready_for_review`: draft PRs skip the 8-shard web e2e to conserve runner capacity, and `check` fails any code pull request that is still a draft or did not pass the full eight-shard web e2e (`e2e-tier=full`).

## Reuse after a clean rebase

When a lane is rebased but every commit keeps the same patch-id, subject and author, `scripts/ops/landing/rebase-equivalence.mjs` treats the new head as patch-equivalent to the tested head. `push-queue` may then post reuse statuses that name the tested SHA instead of waiting for a redundant full run. Before that it runs the whole-repo count and limit gates (type-escape, file-lines, import-cycle, unicode-text, OAR boundary, migration-main; `scripts/ops/landing/whole-repo-gates.mjs`) on the rebased tree and refuses on any red, because two lanes that each pass alone can break them together. It runs the secret scan before reusing evidence, then posts the reuse statuses on the `land/<sha>` branch that the pull request is opened from; the branch is deleted after landing.

## Main guard

`main-guard.yml` reacts to a failed completed `ci` run on `main`. It reruns failed jobs once. If the failure is inherited from the previous run or already fixed (a later main run on a descendant SHA passed the same failed job — or, for any broken `browser-tests (e2e, ...)` shard, passed all eight `browser-tests (e2e, 1..8, 8)` shards in one run; a green run that never ran that job clears nothing), it stops. Otherwise it posts fix-forward comments on the suspect commits and stops short of reverting.

Every fix-forward comment names an owner derived from the breaking commit: Lane/Amp trailer, else the PR head branch and author (`commits/<sha>/pulls`), else the commit author. When none exists the comment and the job log say `NO OWNER COULD BE DERIVED` and the job annotates an error.

## Releases

Desktop and runner release automation selects only green `main` SHAs. Release workflows are downstream consumers of landing evidence; they are not a substitute for preflight. See the workflow files and `docs/ops/desktop-signing.md` for release-specific operations.
