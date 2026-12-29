import { z } from 'zod';
import { fill } from '../i18n/ui/fill.js';
import { UI_SHARED } from '../i18n/ui/shared.js';
import { recordId } from '../protocol/common.js';
import { requiredCapabilitiesSchema } from '../protocol/machine-capabilities.js';
import { SECRET_MIN_CLI_VERSION } from '../protocol/secret.js';
import { BRAND } from '../ui-tokens/brand.js';

export const PERSONA_ROLES = [
  'planner',
  'implementer',
  'code_reviewer',
  'security_auditor',
  'test_engineer',
  'verifier',
] as const;
export type PersonaRole = (typeof PERSONA_ROLES)[number];

export const agentStatusSchema = z.enum(['active']);

export const AGENT_TOOL_SWITCHES = [
  UI_SHARED['agent.tool.push'].zh,
  UI_SHARED['agent.tool.skill_create'].zh,
  UI_SHARED['agent.tool.skill_update'].zh,
] as const;
export type AgentToolSwitch = (typeof AGENT_TOOL_SWITCHES)[number];

export const AGENT_TOOL_PUSH: AgentToolSwitch = UI_SHARED['agent.tool.push'].zh;
export const AGENT_TOOL_SKILL_CREATE: AgentToolSwitch = UI_SHARED['agent.tool.skill_create'].zh;
export const AGENT_TOOL_SKILL_UPDATE: AgentToolSwitch = UI_SHARED['agent.tool.skill_update'].zh;

export const AGENT_TOOL_DEFAULTS: readonly AgentToolSwitch[] = [AGENT_TOOL_PUSH];

export function missingMergeTools(tools: readonly string[]): AgentToolSwitch[] {
  return [AGENT_TOOL_PUSH].filter((tool) => !tools.includes(tool));
}

export const AGENT_TOOL_COPY: Record<(typeof AGENT_TOOL_SWITCHES)[number], string> = {
  [UI_SHARED['agent.tool.push'].zh]: UI_SHARED['agent.tool.push.copy'].zh,
  [UI_SHARED['agent.tool.skill_create'].zh]: UI_SHARED['agent.tool.skill_create.copy'].zh,
  [UI_SHARED['agent.tool.skill_update'].zh]: UI_SHARED['agent.tool.skill_update.copy'].zh,
};

export function filterAgentTools(tools: string[]): string[] {
  return tools.filter((t) => (AGENT_TOOL_SWITCHES as readonly string[]).includes(t));
}

export const AGENT_PERMISSION_COPY = {
  secrets: fill(UI_SHARED['agent.permission.secrets'].zh, {
    binary: BRAND.runnerCommandName,
    version: SECRET_MIN_CLI_VERSION,
  }),
  responsibility: UI_SHARED['agent.permission.responsibility'].zh,
  defaultSkill: UI_SHARED['agent.permission.default_skill'].zh,
  skillsAllowlist: UI_SHARED['agent.permission.skills_allowlist'].zh,
} as const;

export const agentRecordSchema = z.object({
  id: recordId,
  displayName: z.string(),
  description: z.string().nullable(),
  status: agentStatusSchema,
  avatarUrl: z.string().nullable(),
  provider: z.string().nullable(),
  modelId: z.string().nullable(),
  persona: z.enum(PERSONA_ROLES).nullish(),
  thinkingLevel: z.string().nullable(),
  tools: z.array(z.string()),
  secrets: z.array(z.string()),
  defaultSkill: z.string().nullable(),
  skillsAllowlist: z.array(z.string()).nullable(),
  maxConcurrentTasks: z.number().int().nullable().optional(),
  machineId: recordId.nullable().optional(),
  requiredCapabilities: requiredCapabilitiesSchema.nullish(),
});
export type AgentRecord = z.infer<typeof agentRecordSchema>;
