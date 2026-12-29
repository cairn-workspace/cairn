const STORED_SKILL_ROUTE_HEADING = '## 技能路由提示（发送后自动检测，仅建议——先核对再用）';

/** Earlier versions appended this section to the user's stored message. */
export function stripSkillRouteSection(text: string): string {
  const at = text.indexOf(`\n\n${STORED_SKILL_ROUTE_HEADING}`);
  return at === -1 ? text : text.slice(0, at);
}
