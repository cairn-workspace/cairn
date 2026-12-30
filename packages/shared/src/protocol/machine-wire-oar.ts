import { z } from 'zod';
import { oarApprovalDecisionSchema } from '../contracts/oar-approvals.js';
import { serviceTierSchema } from '../models/fast-mode.js';
import { mcpConnectorToolSchema } from '../tools/mcp-connector.js';
import { backgroundTaskSchema } from './background-task.js';
import { recordId } from './common.js';
import { inputOriginSchema } from './input-record.js';
import { projectLandingModeSchema } from './project.js';
import {
  harnessRuntimeSchema,
  helperPolicySchema,
  helperWorkspaceModeSchema,
  oarPreparingSchema,
  oarSessionStatusSchema,
  oarWorkerDispatchRequestSchema,
  oarWorkerInputRequestSchema,
} from './stream.js';
import { workspaceFileInstanceSchema } from './workspace-file.js';

export const oarWorkerLocalWorkspaceSchema = z.object({
  repoKind: z.literal('local'),
  projectId: recordId,
  localPath: z.string().min(1).max(4096),
  baseBranch: z.string().min(1).max(256).nullable().optional(),
  landingMode: projectLandingModeSchema.optional(),
  branch: z.string().min(1).max(256).optional(),
});
export type OarWorkerLocalWorkspace = z.infer<typeof oarWorkerLocalWorkspaceSchema>;

export const oarWorkerGithubWorkspaceSchema = z.object({
  repoKind: z.literal('github'),
  projectId: recordId,
  cloneUrl: z.string().min(1).max(4096),
  baseBranch: z.string().min(1).max(256).nullable().optional(),
  landingMode: projectLandingModeSchema.optional(),
  branch: z.string().min(1).max(256).optional(),
});
export type OarWorkerGithubWorkspace = z.infer<typeof oarWorkerGithubWorkspaceSchema>;

export const oarWorkerWorkspaceSchema = z.discriminatedUnion('repoKind', [
  oarWorkerLocalWorkspaceSchema,
  oarWorkerGithubWorkspaceSchema,
]);
export type OarWorkerWorkspace = z.infer<typeof oarWorkerWorkspaceSchema>;

export const oarWorkerAdditionalWorkspaceSchema = z.discriminatedUnion('repoKind', [
  oarWorkerLocalWorkspaceSchema.extend({
    repoKey: z.string().min(1).max(200),
    slug: z.string().min(1).max(64),
  }),
  oarWorkerGithubWorkspaceSchema.extend({
    repoKey: z.string().min(1).max(200),
    slug: z.string().min(1).max(64),
  }),
]);
export type OarWorkerAdditionalWorkspace = z.infer<typeof oarWorkerAdditionalWorkspaceSchema>;

export const oarWorkerShipSpecSchema = z.object({
  shipId: z.string().min(1).max(128),
  targetBranch: z.string().min(1).max(256),
  customInstruction: z.boolean(),
  additionalTargets: z
    .array(
      z.object({
        repoKey: z.string().min(1).max(200),
        targetBranch: z.string().min(1).max(256),
      }),
    )
    .optional(),
});
export type OarWorkerShipSpec = z.infer<typeof oarWorkerShipSpecSchema>;

export const FORBIDDEN_SERVER_PATH_ENV_KEYS = ['PI_CODING_AGENT_DIR', 'OAR_PI_AGENT_DIR'] as const;

export function findForbiddenServerPathEnvKey(
  env: Readonly<Record<string, string>> | undefined,
): string | null {
  if (env === undefined) return null;
  for (const key of FORBIDDEN_SERVER_PATH_ENV_KEYS) {
    if (Object.hasOwn(env, key)) return key;
  }
  return null;
}

export const machineOarWorkerEventSchema = z
  .object({
    type: z.literal('oar.worker'),
    sessionId: recordId,
    runtime: harnessRuntimeSchema,
    prompt: oarWorkerDispatchRequestSchema.shape.prompt,
    workspace: oarWorkerWorkspaceSchema.optional(),
    projectFolder: recordId.optional(),
    additionalWorkspaces: z.array(oarWorkerAdditionalWorkspaceSchema).optional(),
    runEpoch: z.number().int().positive(),
    clientMessageId: oarWorkerDispatchRequestSchema.shape.clientMessageId,
    promptOrigin: inputOriginSchema.optional(),
    appendSystemPrompt: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    secretNames: z.array(z.string().min(1).max(200)).optional(),
    model: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    serviceTier: serviceTierSchema.optional(),
    accountId: z.string().min(1).max(200).optional(),
    commitIdentity: z
      .object({ name: z.string().min(1).max(200), email: z.string().min(1).max(320) })
      .optional(),
    taskTitle: z.string().min(1).max(500).optional(),
    ship: oarWorkerShipSpecSchema.optional(),
    helperPolicy: helperPolicySchema.optional(),
    disallowedTools: z.array(z.string().min(1).max(128)).max(64).optional(),
    resumesTurn: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    const badKey = findForbiddenServerPathEnvKey(val.env);
    if (badKey !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['env', badKey],
        message: `${badKey} carries a host filesystem path and must never cross the runner wire protocol`,
      });
    }
  });
export type MachineOarWorkerEvent = z.infer<typeof machineOarWorkerEventSchema>;

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function assertNoServerFilesystemPathInRemoteDispatch(
  event: MachineOarWorkerEvent,
  serverRoots: readonly (string | null | undefined)[],
): void {
  const roots = serverRoots
    .map((r) => (typeof r === 'string' ? stripTrailingSlashes(r.trim()) : ''))
    .filter((r) => r.length > 1);
  if (roots.length === 0) return;
  const checkValue = (field: string, value: string | undefined) => {
    if (!value) return;
    for (const root of roots) {
      if (value === root || value.startsWith(`${root}/`)) {
        throw new Error(`remote runner payload leaked server filesystem path in ${field}: ${root}`);
      }
    }
  };
  if (event.env !== undefined) {
    for (const [k, v] of Object.entries(event.env)) {
      checkValue(`env.${k}`, v);
    }
  }
  if (event.workspace?.repoKind === 'local') {
    checkValue('workspace.localPath', event.workspace.localPath);
  }
  if (event.additionalWorkspaces !== undefined) {
    for (const [index, extra] of event.additionalWorkspaces.entries()) {
      if (extra.repoKind === 'local') {
        checkValue(`additionalWorkspaces.${index}.localPath`, extra.localPath);
      }
    }
  }
}

export const machineOarWorkerCredentialRequestSchema = z.object({
  sessionId: z.string().min(1).max(256),
  runEpoch: z.number().int().positive(),
  requestId: z.string().min(1).max(256),
  forceGitRefresh: z.boolean().optional(),
});
export type MachineOarWorkerCredentialRequest = z.infer<
  typeof machineOarWorkerCredentialRequestSchema
>;

export const machineOarGitCredentialSchema = z.object({
  kind: z.enum(['app', 'unattributed']).optional(),
  username: z.string().min(1).max(256),
  password: z.string().min(1).max(4096),
  url: z.string().min(1).max(2048),
  expiresAt: z.number().int().positive().optional(),
});
export type MachineOarGitCredential = z.infer<typeof machineOarGitCredentialSchema>;

export const machineOarWorkerCredentialPiAgentSchema = z.object({
  allowedProviderIds: z.array(z.string()),
  providers: z.record(z.string(), z.unknown()),
  auth: z.record(z.string(), z.object({ type: z.literal('api_key'), key: z.string() })),
});
export type MachineOarWorkerCredentialPiAgent = z.infer<
  typeof machineOarWorkerCredentialPiAgentSchema
>;

export const machineOarStdioMcpServerSchema = z.object({
  slug: z.string().min(1).max(120),
  command: z.string().min(1).max(500),
  args: z.array(z.string().max(2000)).max(200).default([]),
  env: z.record(z.string().min(1).max(200), z.string().max(32_768)).default({}),
  tools: z.array(mcpConnectorToolSchema).max(500).optional(),
});
export type MachineOarStdioMcpServer = z.infer<typeof machineOarStdioMcpServerSchema>;

export const machineOarWorkerCredentialResponseSchema = z
  .object({
    env: z.record(z.string(), z.string()),
    piAgent: machineOarWorkerCredentialPiAgentSchema.optional(),
    stdioMcpServers: z.array(machineOarStdioMcpServerSchema).max(64).optional(),
    git: machineOarGitCredentialSchema.optional(),
    additionalGit: z.array(machineOarGitCredentialSchema).optional(),
  })
  .superRefine((val, ctx) => {
    const badKey = findForbiddenServerPathEnvKey(val.env);
    if (badKey !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['env', badKey],
        message: `${badKey} carries a host filesystem path and must never cross the runner credential protocol`,
      });
    }
  });
export type MachineOarWorkerCredentialResponse = z.infer<
  typeof machineOarWorkerCredentialResponseSchema
>;

export const machineOarWorkerInputEventSchema = z.object({
  type: z.literal('oar.worker.input'),
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
  text: oarWorkerInputRequestSchema.shape.text,
  clientMessageId: oarWorkerInputRequestSchema.shape.clientMessageId,
  interrupt: z.boolean().optional(),
  origin: inputOriginSchema.optional(),
});
export type MachineOarWorkerInputEvent = z.infer<typeof machineOarWorkerInputEventSchema>;

export const machineOarWorkerAbortEventSchema = z.object({
  type: z.literal('oar.worker.abort'),
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
  reason: z.string().optional(),
});
export type MachineOarWorkerAbortEvent = z.infer<typeof machineOarWorkerAbortEventSchema>;

export const machineOarWorkerDisposeEventSchema = z.object({
  type: z.literal('oar.worker.dispose'),
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
  reason: z.string().optional(),
});
export type MachineOarWorkerDisposeEvent = z.infer<typeof machineOarWorkerDisposeEventSchema>;

export const machineOarWorkerStopTaskEventSchema = z.object({
  type: z.literal('oar.worker.stopTask'),
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
  taskId: backgroundTaskSchema.shape.taskId,
});
export type MachineOarWorkerStopTaskEvent = z.infer<typeof machineOarWorkerStopTaskEventSchema>;

export const machineOarWorkerControlActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('contextBreakdown') }),
  z.object({ action: z.literal('setModel'), model: z.string().min(1) }),
  z.object({ action: z.literal('setEffort'), effort: z.string().min(1) }),
  z.object({
    action: z.literal('answer_approval'),
    requestId: z.string().min(1),
    decision: oarApprovalDecisionSchema,
  }),
  z.object({
    action: z.literal('configure'),
    model: z.string().min(1).optional(),
    effort: z.string().min(1).nullable().optional(),
  }),
  z.object({
    action: z.literal('sideQuestion'),
    question: z.string().min(1),
    model: z.string().min(1).optional(),
  }),
]);
export type MachineOarWorkerControlAction = z.infer<typeof machineOarWorkerControlActionSchema>;

export const machineOarWorkerControlEventSchema = z.object({
  type: z.literal('oar.worker.control'),
  requestId: z.string().min(1).max(256),
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
  runtime: harnessRuntimeSchema.optional(),
  runtimeSessionId: z.string().min(1).optional(),
  cwd: z.string().optional(),
  payload: machineOarWorkerControlActionSchema,
});
export type MachineOarWorkerControlEvent = z.infer<typeof machineOarWorkerControlEventSchema>;

export const machineOarWorkerControlResultBodySchema = z.object({
  requestId: z.string().min(1).max(256),
  runEpoch: z.number().int().positive(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});
export type MachineOarWorkerControlResultBody = z.infer<
  typeof machineOarWorkerControlResultBodySchema
>;

export const machineOarSessionStatusBodySchema = z.object({
  sessionId: recordId,
  status: oarSessionStatusSchema,
  runEpoch: z.number().int().positive(),
  runtimeSessionId: z.string().min(1).optional(),
  workspace: workspaceFileInstanceSchema.optional(),
  preparing: oarPreparingSchema.optional(),
  error: z
    .object({
      code: z.string().min(1).max(200),
      message: z.string().min(1).max(2000),
    })
    .optional(),
});
export type MachineOarSessionStatusBody = z.infer<typeof machineOarSessionStatusBodySchema>;

export const machineOarHelperRegisterBodySchema = z.object({
  parentRunEpoch: z.number().int().positive(),
  helperKey: z.string().min(1).max(200),
  runtime: harnessRuntimeSchema,
  runtimeSessionId: z.string().min(1).optional(),
  workspaceMode: helperWorkspaceModeSchema.default('own'),
});
export type MachineOarHelperRegisterBody = z.infer<typeof machineOarHelperRegisterBodySchema>;

export const machineOarHelperWaitSlotRequestSchema = z.object({
  timeoutMs: z.number().int().min(100).max(60_000).optional(),
});
export type MachineOarHelperWaitSlotRequest = z.infer<typeof machineOarHelperWaitSlotRequestSchema>;

export const machineOarHelperWaitSlotResponseSchema = z.object({
  status: z.enum(['admitted', 'queued', 'cancelled']),
  sessionStatus: oarSessionStatusSchema.optional(),
});
export type MachineOarHelperWaitSlotResponse = z.infer<
  typeof machineOarHelperWaitSlotResponseSchema
>;
