export const SKILL_CREATOR_SKILL_MD = `---
name: skill-creator
description: Guide for authoring or updating a reusable local Cairn skill (SKILL.md + optional executable scripts) when the owner asks for one or agrees to save a reusable workflow.
---

# Skill Creator

Use this guide when authoring or updating a reusable Cairn skill (\`SKILL.md\`).

## Structure

- Directory name: directory-safe skill id (letters/digits, may include \`.\`, \`-\`, \`_\`, max 64 chars)
- Entry file: \`<skill-id>/SKILL.md\` (YAML frontmatter \`name\` must match the skill id, plus a concise \`description\`)
- Optional runnable scripts: \`<skill-id>/scripts/<name>.mjs\` (or \`.sh\`)

Example \`SKILL.md\`:

\`\`\`markdown
---
name: my-skill
description: Do a specific reusable task.
---

# My Skill

## Scope & Permissions
- Access: read-only / mutating (state clearly)
- Required CLIs / env vars: \`cairn\`, \`gh\`, \`jq\` (list only what it uses)

## Usage
Run \`./scripts/run.mjs --help\` or follow the steps below.
\`\`\`

## Authoring Rules

- **Runnable scripts**: Bundle deterministic helper logic as \`scripts/<name>.mjs\` (or \`.sh\`). Cairn syncs executable scripts (\`executable: true\`, mode \`0755\`) across connected Runners via \`skills-mcp-sync\`.
- **CLI & pipes**: Prefer composing \`cairn\` CLI commands (e.g., \`cairn ls --json\`, \`cairn memory ...\`, \`cairn skills ...\`) and standard tools (\`gh\`, \`jq\`) with concise structured stdout filtering instead of dumping raw blobs.
- **Permissions & secrets**: Document read-only vs mutating scope and required env vars in \`SKILL.md\`. Never hardcode API keys, tokens, or secrets in \`SKILL.md\` or scripts; read from environment variables or request them through Cairn's secret channel.
- **Dry-run before finishing**: Execute each new or modified script once on a safe read-only check or \`--help\`, verify exit code 0 and expected output, and report the check.
- **Install, hot-sync, and rollback**: Save or update via \`cairn skills create\` / \`cairn skills update\` (updates automatically snapshot the prior version under \`.history/\` and sync across Runners). Inspect snapshots with \`cairn skills versions --id <skill-id>\` and restore with \`cairn skills rollback --id <skill-id>\` if an update regresses. Respect locked skills (\`409\`)—never recreate under a different name to bypass a lock.
- **Proactive suggestion**: After completing a genuinely reusable multi-step workflow, suggest in one sentence saving it as a skill—never install silently without owner agreement.
- **Coordinator turns**: Delegate skill file creation or edits via \`dispatch_task\` so a worker writes and dry-runs the files inside the target workspace instead of mutating files directly.
- **Conflicts**: Do not overwrite an existing skill blindly. If the name already exists, explain the conflict and ask the owner before choosing a different name or update path.
`;
