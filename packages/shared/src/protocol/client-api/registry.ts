import { AGENT_SETTINGS_API_OPS } from './ops-agent-settings.js';
import { ARTIFACT_NOTE_API_OPS } from './ops-artifacts.js';
import { CONVERSATION_API_OPS } from './ops-conversations.js';
import { FEEDBACK_API_OPS } from './ops-feedback.js';
import { MEMORY_API_OPS } from './ops-memories.js';
import { META_AND_WORKSPACE_API_OPS } from './ops-meta.js';
import { SKILLS_API_OPS } from './ops-skills.js';
import { TODO_AND_PROJECT_API_OPS } from './ops-todos.js';
import {
  AGENT_TOOL_GROUP_IDS,
  type AgentPolicyRisk,
  type AgentToolGroupId,
  type AgentToolPolicySummary,
  type CairnApiOpDef,
  type CairnApiTransport,
  type CairnOpInput,
  type CairnRequestContext,
  DEFAULT_AGENT_TOOL_GROUPS,
} from './types.js';

export const CAIRN_API_OPS: readonly CairnApiOpDef[] = [
  ...CONVERSATION_API_OPS,
  ...TODO_AND_PROJECT_API_OPS,
  ...META_AND_WORKSPACE_API_OPS,
  ...ARTIFACT_NOTE_API_OPS,
  ...MEMORY_API_OPS,
  ...SKILLS_API_OPS,
  ...AGENT_SETTINGS_API_OPS,
  ...FEEDBACK_API_OPS,
];

export const CAIRN_API_OP_BY_ID: ReadonlyMap<string, CairnApiOpDef> = new Map(
  CAIRN_API_OPS.map((op) => [op.id, op]),
);

export function normalizeAgentToolGroups(
  input?: Partial<Record<AgentToolGroupId, boolean>> | null,
): Record<AgentToolGroupId, boolean> {
  return {
    'read-settings':
      typeof input?.['read-settings'] === 'boolean'
        ? input['read-settings']
        : DEFAULT_AGENT_TOOL_GROUPS['read-settings'],
    'switch-runtime':
      typeof input?.['switch-runtime'] === 'boolean'
        ? input['switch-runtime']
        : DEFAULT_AGENT_TOOL_GROUPS['switch-runtime'],
    'workspace-ops':
      typeof input?.['workspace-ops'] === 'boolean'
        ? input['workspace-ops']
        : DEFAULT_AGENT_TOOL_GROUPS['workspace-ops'],
    'confirm-actions':
      typeof input?.['confirm-actions'] === 'boolean'
        ? input['confirm-actions']
        : DEFAULT_AGENT_TOOL_GROUPS['confirm-actions'],
  };
}

export function listAgentVisibleOps(
  groups?: Partial<Record<AgentToolGroupId, boolean>> | null,
  ops: readonly CairnApiOpDef[] = CAIRN_API_OPS,
): CairnApiOpDef[] {
  const effective = normalizeAgentToolGroups(groups);
  return ops.filter(
    (op) => op.agentPolicy.risk !== 'forbid' && effective[op.agentPolicy.group] === true,
  );
}

export type AgentOpAccessResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly status: 403;
      readonly reason: 'forbidden_op' | 'group_disabled' | 'requires_confirmation';
      readonly group: AgentToolGroupId;
      readonly risk: AgentPolicyRisk;
    };

export function evaluateAgentOpAccess(
  op: CairnApiOpDef,
  groups?: Partial<Record<AgentToolGroupId, boolean>> | null,
): AgentOpAccessResult {
  const effective = normalizeAgentToolGroups(groups);
  if (op.agentPolicy.risk === 'forbid') {
    return {
      allowed: false,
      status: 403,
      reason: 'forbidden_op',
      group: op.agentPolicy.group,
      risk: op.agentPolicy.risk,
    };
  }
  if (!effective[op.agentPolicy.group]) {
    return {
      allowed: false,
      status: 403,
      reason: 'group_disabled',
      group: op.agentPolicy.group,
      risk: op.agentPolicy.risk,
    };
  }
  if (op.agentPolicy.risk === 'confirm') {
    return {
      allowed: false,
      status: 403,
      reason: 'requires_confirmation',
      group: op.agentPolicy.group,
      risk: op.agentPolicy.risk,
    };
  }
  return { allowed: true };
}

export function summarizeAgentToolPolicies(
  groups?: Partial<Record<AgentToolGroupId, boolean>> | null,
  ops: readonly CairnApiOpDef[] = CAIRN_API_OPS,
): AgentToolPolicySummary {
  const effective = normalizeAgentToolGroups(groups);
  const groupCounts: Record<AgentToolGroupId, number> = {
    'read-settings': 0,
    'switch-runtime': 0,
    'workspace-ops': 0,
    'confirm-actions': 0,
  };
  const riskCounts: Record<AgentPolicyRisk, number> = {
    low: 0,
    confirm: 0,
    forbid: 0,
  };
  const blockedOps: string[] = [];
  for (const op of ops) {
    if (AGENT_TOOL_GROUP_IDS.includes(op.agentPolicy.group)) {
      groupCounts[op.agentPolicy.group] += 1;
    }
    riskCounts[op.agentPolicy.risk] += 1;
    if (op.agentPolicy.risk === 'forbid' || !effective[op.agentPolicy.group]) {
      blockedOps.push(op.id);
    }
  }
  blockedOps.sort((a, b) => a.localeCompare(b));
  return { groupCounts, riskCounts, blockedOps };
}

export function listCliApiOps(ops: readonly CairnApiOpDef[] = CAIRN_API_OPS): CairnApiOpDef[] {
  return ops.filter((op) => op.uiOnly !== true);
}

export function listCliApiDomains(ops: readonly CairnApiOpDef[] = CAIRN_API_OPS): string[] {
  const seen = new Set<string>();
  for (const op of listCliApiOps(ops)) {
    seen.add(op.domain);
  }
  return [...seen].sort();
}

export const CAIRN_API_CLI_DOMAINS: ReadonlySet<string> = new Set(listCliApiDomains());

export function findCliApiOp(
  domain: string,
  action: string,
  ops: readonly CairnApiOpDef[] = CAIRN_API_OPS,
): CairnApiOpDef | undefined {
  return ops.find((op) => op.uiOnly !== true && op.domain === domain && op.action === action);
}

export function invokeCairnApiOp<T = unknown>(
  transport: CairnApiTransport,
  op: CairnApiOpDef,
  input: CairnOpInput,
  ctx?: CairnRequestContext,
): Promise<T> {
  const path = op.buildPath(input);
  const body = op.buildBody ? op.buildBody(input, ctx) : undefined;
  return body === undefined ? transport<T>(op.method, path) : transport<T>(op.method, path, body);
}
