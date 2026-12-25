export const SKILL_CREATOR_SKILL_MD = `---
name: skill-creator
description: Guide for authoring, scripting, verifying, and safely evolving local Cairn skills (SKILL.md + executable scripts) when the owner requests a skill or after solving a repeatable multi-step workflow.
---

# Skill Creator

Use this guide when authoring, scripting, or updating a reusable Cairn skill (\`SKILL.md\` and optional executable helper scripts).

## When to Proactively Suggest Saving a Skill

- After completing a non-trivial, repeatable multi-step procedure (3+ steps, custom CLI pipeline, or recurring verification workflow), proactively ask the owner whether they would like to save it as a reusable skill.
- Never silently create or overwrite a skill without owner intent; if a skill id already exists, inspect it first (\`cairn skills get --id <id>\`) and ask before replacing.

## Rules & Structure

- Directory name: directory-safe skill id (letters/digits, may include \`.\`, \`-\`, \`_\`, max 64 chars).
- Entry file: \`<skill-id>/SKILL.md\` with YAML frontmatter containing \`name\` (matching the skill id) and \`description\`.
- Keep \`SKILL.md\` focused and concise: state trigger conditions, step-by-step commands, and verification checks; put reusable logic in \`scripts/\` rather than duplicating long shell snippets.
- On Coordinator turns, delegate skill creation or edits via \`dispatch_task\` so a worker writes inside the target workspace.

## Executable Scripts & CLI Composition

- Bundle deterministic automation under \`scripts/\` (e.g., \`scripts/run.sh\`, \`scripts/check.mjs\`) and set \`executable: true\` in the skill file payload so Cairn syncs executable permissions (\`0755\`) across Runners.
- Compose built-in \`cairn\` CLI commands (e.g., \`cairn skills ls\`, \`cairn skills get --id <id>\`, \`cairn todos ls\`, \`cairn memories ls\`) instead of hardcoding raw HTTP \`/api/\` calls or host ports.
- Always support a \`--dry-run\` flag (or read-only preflight mode) in scripts that mutate state so operators and agents can preview changes safely before executing.

## Permissions, Secrets & Safety Hygiene

- Never hardcode API keys, tokens, passwords, or private credentials in \`SKILL.md\` or \`scripts/\`. Read secrets strictly from environment variables or OS keychains at runtime and fail fast with a clear message if unset.
- Respect least privilege: separate read-only inspection from mutating steps, and confirm destructive or external side effects before running.
- Never modify locked skills without explicit owner unlock (\`cairn skills lock --id <id> --locked false\`).

## Dry-Run Verification & Rollback

1. Inspect existing state: \`cairn skills ls\` / \`cairn skills get --id <id>\`.
2. Run any bundled script in dry-run mode (e.g., \`./scripts/run.sh --dry-run\`) and validate syntax (\`bash -n\`, \`node --check\`) before saving.
3. Save or update via \`cairn skills create\` / \`cairn skills update\` (updates automatically snapshot the previous version under \`.history/<skillId>/<versionId>\`).
4. If an update regresses behavior, list snapshots with \`cairn skills versions --id <id>\` and revert cleanly with \`cairn skills rollback --id <id> --version <versionId>\` (rollbacks are themselves snapshotted and reversible).

Example \`SKILL.md\`:

\`\`\`markdown
---
name: my-skill
description: Run a repeatable workflow with a dry-run verifiable helper script.
---

# My Skill

1. Preview with \`./scripts/run.sh --dry-run\`.
2. Execute with \`./scripts/run.sh\` once verified.
\`\`\`
`;
