---
name: retro-cairn
description: Runbook for a failed pull request, a queue drop, a user correction, a rollback or a repeat mistake. Find where it started, fix it there and land the earliest guard. Also run it at wrap-up.
---

# retro-cairn

## 1. Read the failure

- Failed check: `gh pr checks <n>`, then `gh run view --job <job-id> --log-failed`.
- Dropped by the queue: `gh run list --workflow ci.yml --event merge_group`, then the failed job of the run whose branch names your pull request.
- Correction from the owner: quote their words.

Write one sentence: what went wrong, and which step or sentence led to it.

## 2. Sort it

| What you found | Do this |
|---|---|
| Your change is wrong | Fix the cause in the same pull request, then step 3 |
| Your change is right and the check is wrong | Fix the check, with the real case as its test |
| Your change and another one conflict | Rebase, and test the behaviour they share |
| Unrelated to your change | Search open issues for the test's name. Open one with the name, the error line and the log link, or add the link to the existing one. Rerun once with `gh run rerun <id> --failed`; if it fails again, fix it first |

## 3. Choose the guard

Take the first one that can stop this kind of mistake:

1. Code: a type, a default or an API that makes the mistake impossible.
2. A check on the pull request: a test, a lint rule or a gate. Prove it on the real mistake: red before, green after (`node scripts/testing/red-on-parent.mjs -- <test cmd>`).
3. A sentence in the nearest `AGENTS.md`: replace the sentence that led to the mistake.
4. A step in a skill.

When a mistake comes back, start again at 1. When the guard is 3 or 4, say in the pull request why a check cannot catch it.

## 4. Record it

The pull request description names the cause and the guard. The reply to the owner lists each mistake with its guard.

## Design taste

Read `references/learn-taste/README.md` (`emilkowalski/skills@64eb3deb9a5fbfa041faf783e0bc3fd635872e9c`, MIT `references/LICENSE`) and capture concrete regressions. Ask the owner before changing a design decision or a protected path.
