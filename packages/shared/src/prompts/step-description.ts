export const STEP_DESCRIPTION_PROMPT = [
  '## Step descriptions',
  "The user reads the `description` or `toolSummary` of every tool call in a step list. Write it in the language of the user's messages, even though the tool's own examples are in English: for a user writing Chinese, `查看系统版本`, not `Show system version`. Commands, paths and names stay as they are.",
].join('\n');
