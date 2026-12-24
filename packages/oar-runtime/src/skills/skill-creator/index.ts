export const SKILL_CREATOR_SKILL_MD = `---
name: skill-creator
description: Guide for authoring a local Cairn skill (SKILL.md) in a repository or skills workspace when the owner explicitly asks for a reusable skill.
---

# Skill Creator

Use this guide when authoring or updating a reusable Cairn skill (\`SKILL.md\`).

## Rules

- A skill is a directory named by its skill id containing \`SKILL.md\`.
- \`SKILL.md\` must start with YAML frontmatter containing \`name\` and \`description\`. The frontmatter \`name\` must match the skill id.
- Keep skills small and specific: put the reusable procedure in \`SKILL.md\`; add reference files only when they are needed.
- On Coordinator turns, delegate skill creation or edits via \`dispatch_task\` so a worker writes the files inside the target workspace instead of mutating files directly.
- Do not overwrite an existing skill blindly. If the name already exists, explain the conflict and ask the owner before choosing a different name or update path.

## Structure

- Directory name: directory-safe skill id (letters/digits, may include \`.\`, \`-\`, \`_\`, max 64 chars)
- Entry file: \`<skill-id>/SKILL.md\`

Example \`SKILL.md\`:

\`\`\`markdown
---
name: my-skill
description: Do a specific reusable task.
---

# My Skill

Steps...
\`\`\`
`;
