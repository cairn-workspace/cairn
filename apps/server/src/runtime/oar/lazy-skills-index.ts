export function buildLazySkillsIndexBlock(
  skills: ReadonlyArray<{ id: string; name: string; description?: string | null }>,
): string {
  if (skills.length === 0) return '';
  const lines = skills.map((s) => {
    const desc = s.description ? ` — ${s.description}` : '';
    return `- ${s.name}${desc} (URI: skill://${s.id}/SKILL.md)`;
  });
  return [
    '## Available Skills (Lazy Index)',
    'Load full skill instructions only when relevant to the task via skill://<id>/SKILL.md:',
    ...lines,
  ].join('\n');
}
