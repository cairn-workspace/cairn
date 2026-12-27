# Writing prompts

For any change to text a model reads: `packages/shared/src/prompts/`, `apps/server/src/prompts/`, and tool descriptions.

## Write

1. **Start from a failure.** Name the request the model got wrong and how often. Add a rule only for a failure you have seen; delete a rule when the model does the same without it.
2. **Work it into the line it belongs to.** Rewrite that line so it covers the new case. Open a new section only for a new subject.
3. **Say it once.** Before adding, look for the same rule elsewhere in the prompt and in the tool descriptions, and keep one.
4. **Tell the model what to do and when.** Leave out how the client works inside, unless the model acts differently because of it. Put when-to-use before how-to-use.
5. **Name things exactly.** Every tool, component, attribute and icon named in a prompt exists in the code under that name.

## Size

`apps/server/test/coordinator-prompt-size.test.ts` records the size of the Coordinator prompt. It asks for a second look, and it is not a budget to fit into. When it fails, do steps 2 and 3. If an important rule still needs the room, keep the rule and raise the number in the same change.

## Measure

Run the same requests on a real model with the old text and the new text, at least three times each, and put both results in the PR. Shorter is an improvement only when the results hold.

| Text | Suite |
|---|---|
| Coordinator protocol, tools | `pnpm cairn eval run --suite coordinator` |
| Drawings and components (`reply-ui.ts`) | `eval/suites/reply-drawing/runner.ts --prompt-file <candidate.txt>` |
| Suggested replies | `--suite suggest-replies` |
| Worker prompts, tools | `--suite worker-tools` |
| Memory | `--suite memory` |

When no case covers the failure, add one first. `docs/ops/eval-playbook.md` has the run rules.

## Land

Show the owner the exact old and new text with the results. The PR needs their `approved` label (`scripts/gates/prompt-approval-gate.mjs`).
