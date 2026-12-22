import { z } from 'zod';
import { modelUsageSchema, providerConfigSchema, toolCallRecordSchema } from '../agent-backend.js';
import { agentTodoReportSchema } from '../agent-todo.js';
import { backgroundTaskSchema } from '../background-task.js';
import { MACHINE_DEVICE_KEY_PATTERN, MACHINE_TOKEN_PATTERN } from '../brand.js';
import { addVendorLoginUrlIssue, httpsUrlSchema, vendorLoginUrlSchema } from '../external-url.js';
import { desiredHarnessVersionsSchema } from '../harness-desired-state.js';
import { acpAgentSpecSchema } from '../oar-harnesses.js';
import { epochMs, recordId } from '../records/common.js';
import { inputOriginSchema } from '../records/input-record.js';
import { hostKeySchema, machineRecordSchema, machineSyncHealthSchema } from '../records/machine.js';
import {
  antigravityModelSchema,
  GITHUB_PUSH_MAX_REPOS,
  quotaGroupSchema,
} from '../records/machine-capabilities.js';
import { mcpConnectorToolSchema } from '../records/mcp-connector.js';
import {
  answerDeliveryViaSchema,
  messageRoleSchema,
  transcriptRowSchema,
} from '../records/message.js';
import { claudeCodeReportSchema, managedUpdateRuntimeSchema } from '../records/model-source.js';
import { projectLandingModeSchema } from '../records/project.js';
import { providerFailureSchema } from '../records/provider.js';
import { reviewVerdictSchema } from '../records/review.js';
import { accountLoginQrSchema, accountVendorSchema } from '../records/runner-accounts.js';
import { MAX_COMPUTER_SKILL_FILES, MAX_COMPUTER_SKILLS } from '../records/skill.js';
import { stepActivityReportSchema, stepRecordSchema } from '../records/step.js';
import {
  harnessRuntimeSchema,
  helperPolicySchema,
  helperReportDeliveryStateSchema,
  helperReportOutcomeSchema,
  helperWorkspaceModeSchema,
  oarSessionSchema,
  oarSessionStatusSchema,
  oarWorkerDispatchRequestSchema,
  oarWorkerInputRequestSchema,
} from '../records/stream.js';
import { verifyVerdictSchema } from '../records/verify.js';
import { skillInjectionFactsSchema } from '../skill-injection-check.js';
import {
  type StepFailureDetail,
  stepFailureCodeSchema,
  stepFailureDetailSchema,
} from '../task-failure.js';
import { accountChangeRequestIdSchema } from './account-change-wire.js';
import { machineAccountSyncStreamEventSchemas } from './account-sync-wire.js';
import { machineToolRelayBodySchema } from './chief-tools.js';
import {
  CLAIM_PAYLOAD_VERSION,
  type ClaimedStep,
  type ClaimPayloadVersion,
  claimedStepSchema,
  claimedStepV1Schema,
  claimPayloadVersionOf,
  claimPayloadVersionSchema,
  type LocalFolderActionCommand,
  type LocalMergeCommand,
  localFolderActionCommandSchema,
  localMergeCommandSchema,
  type MachineClaimBody,
  type MachineClaimResponse,
  machineClaimBodySchema,
  machineClaimResponseSchema,
} from './claim-payload.js';
import { computerCallSchema } from './computer.js';
import { computerPresenceListSchema } from './computer-presence.js';
import { computerScreenRequestSchema } from './computer-screen.js';
import { machineJsonSchema } from './executor.js';
import { machineToolCallEventSchema } from './machine-tool.js';
import { machineModelCheckEventSchema } from './model-check-wire.js';
import { accountLoginStateSchema } from './sse.js';
import {
  workspaceFileInstanceSchema,
  workspaceFileRawReadEventSchema,
  workspaceFileReadEventSchema,
} from './workspace-file.js';
import { workspaceTestMergeEventSchema } from './workspace-test-merge.js';

const legacyHostKeysSchema = z.array(hostKeySchema).max(8);
const retireMachineTokenSchema = z.string().regex(MACHINE_TOKEN_PATTERN);

export const MACHINE_ENROLL_CHALLENGE_SUBJECT = 'enroll';
export const machineDeviceProofShape = {
  devicePublicKey: z.string().regex(MACHINE_DEVICE_KEY_PATTERN).optional(),
  deviceChallenge: z.string().min(1).max(256).optional(),
  deviceSignature: z.string().regex(MACHINE_DEVICE_KEY_PATTERN).optional(),
};

export const machineEnrollBodySchema = z.object({
  teamId: recordId,
  name: z.string().optional(),
  cliVersion: z.string().optional(),
  claudeCode: claudeCodeReportSchema.optional(),
  capabilities: z.unknown().optional(),
  hostKey: hostKeySchema.optional(),
  legacyHostKeys: legacyHostKeysSchema.optional(),
  ...machineDeviceProofShape,
});
export type MachineEnrollBody = z.infer<typeof machineEnrollBodySchema>;

export const machineEnrollResponseSchema = machineJsonSchema
  .omit({ hostKey: true, token: true })
  .extend({ token: machineJsonSchema.shape.token.unwrap() });
export type MachineEnrollResponse = z.infer<typeof machineEnrollResponseSchema>;

export const MACHINE_ENROLL_TTL_MS = 600_000;

export const machineEnrollStartBodySchema = z.object({
  teamId: recordId.optional(),
  name: z.string().optional(),
  hostKey: hostKeySchema.optional(),
  legacyHostKeys: legacyHostKeysSchema.optional(),
  ...machineDeviceProofShape,
});
export const machineEnrollStartResponseSchema = z.object({
  enrollId: z.string(),
  url: z.string(),
  code: z.string().optional(),
  pollSecret: z.string().optional(),
});

export const machineEnrollPollBodySchema = z.object({
  enrollId: z.string(),
  pollSecret: z.string().min(1).max(256).optional(),
});
export const machineEnrollPollResponseSchema = z.union([
  z.object({
    status: z.literal('pending'),
    name: z.string().optional(),
    code: z.string().optional(),
  }),
  z.object({
    status: z.literal('authorized'),
    machine: machineEnrollResponseSchema.optional(),
    name: z.string().optional(),
  }),
  z.object({ status: z.literal('expired') }),
  z.object({ status: z.literal('rejected') }),
]);
export type MachineEnrollPollResponse = z.infer<typeof machineEnrollPollResponseSchema>;

export const pendingMachineEnrollmentSchema = z.object({
  enrollId: z.string(),
  name: z.string().optional(),
  code: z.string(),
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
});
export type PendingMachineEnrollment = z.infer<typeof pendingMachineEnrollmentSchema>;
export const pendingMachineEnrollmentsResponseSchema = z.object({
  enrollments: z.array(pendingMachineEnrollmentSchema),
});

export function enrollDisplayName(name: string | undefined): string | undefined {
  if (name === undefined || name.trim() === '' || name.length > 253 || /\p{C}/u.test(name))
    return undefined;
  return name;
}

export const machineEnrollConfirmBodySchema = z.union([
  z.object({ enrollId: z.string(), retireToken: retireMachineTokenSchema.optional() }),
  z.object({ code: z.string().max(32), retireToken: retireMachineTokenSchema.optional() }),
]);

export function normalizeEnrollCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '');
}

export const machineMeResponseSchema = machineRecordSchema;

export const MACHINE_ACCESS_TOKEN_PREFIX = 'cmt1.';
export const MACHINE_CREDENTIAL_SIGNATURE_PURPOSE = 'cairn-machine-credential-v1';

export const machineCredentialBindBodySchema = z.object({
  devicePublicKey: z.string().regex(MACHINE_DEVICE_KEY_PATTERN),
});
export type MachineCredentialBindBody = z.infer<typeof machineCredentialBindBodySchema>;

export const machineCredentialChallengeBodySchema = z.object({
  machineId: recordId.or(z.literal(MACHINE_ENROLL_CHALLENGE_SUBJECT)),
});
export const machineCredentialChallengeResponseSchema = z.object({
  challenge: z.string().min(1).max(256),
});

export const machineCredentialTokenBodySchema = z.object({
  machineId: recordId,
  challenge: z.string().min(1).max(256),
  signature: z.string().regex(MACHINE_DEVICE_KEY_PATTERN),
});
export const machineCredentialTokenResponseSchema = z.object({
  token: z.string().startsWith(MACHINE_ACCESS_TOKEN_PREFIX).max(512),
  expiresInMs: z.number().int().positive(),
});
export type MachineCredentialTokenResponse = z.infer<typeof machineCredentialTokenResponseSchema>;

export const machinePresenceHeldSessionSchema = z.object({
  sessionId: recordId,
  runEpoch: z.number().int().positive(),
  phase: z.string().min(1).max(64),
  terminal: z.boolean().optional(),
});
export type MachinePresenceHeldSession = z.infer<typeof machinePresenceHeldSessionSchema>;

export const machinePresenceBodySchema = z.object({
  computers: computerPresenceListSchema.optional(),
  cliVersion: z.string().optional(),
  claudeCode: claudeCodeReportSchema.optional(),
  capabilities: z.unknown().optional(),
  connectionId: z.string().min(1).max(64).nullable().optional(),
  hostKey: hostKeySchema.optional(),
  legacyHostKeys: legacyHostKeysSchema.optional(),
  bootId: z.string().min(1).max(128).optional(),
  held: z.array(machinePresenceHeldSessionSchema).max(500).optional(),
  syncHealth: machineSyncHealthSchema.optional(),
});
export type MachinePresenceBody = z.infer<typeof machinePresenceBodySchema>;
export const machineOkResponseSchema = z.object({ ok: z.literal(true) });

export const machinePresenceActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('close'),
    sessionId: recordId,
    runEpoch: z.number().int().positive(),
    reason: z
      .enum(['session_closed', 'stale_run_epoch', 'stopping', 'foreign', 'duplicate'])
      .optional(),
  }),
  z.object({
    type: z.literal('accept_terminal'),
    sessionId: recordId,
    runEpoch: z.number().int().positive(),
  }),
]);
export type MachinePresenceAction = z.infer<typeof machinePresenceActionSchema>;

export const machinePresenceResponseSchema = machineOkResponseSchema.extend({
  githubRepos: z.array(z.string().min(3).max(200)).max(GITHUB_PUSH_MAX_REPOS).optional(),
  update: z
    .object({ targetVersion: z.string().min(1).max(64), required: z.boolean().optional() })
    .optional(),
  desiredHarnessVersions: desiredHarnessVersionsSchema.optional(),
  syncRevision: z.string().min(1).max(128).optional(),
  actions: z.array(machinePresenceActionSchema).max(500).optional(),
});
export type MachinePresenceResponse = z.infer<typeof machinePresenceResponseSchema>;

export const MACHINE_WORKSPACE_QUERY_MAX = 500;

export const machineWorkspaceReclaimBodySchema = z.object({
  conversationIds: z.array(recordId).max(MACHINE_WORKSPACE_QUERY_MAX),
});
export type MachineWorkspaceReclaimBody = z.infer<typeof machineWorkspaceReclaimBodySchema>;

export const machineWorkspaceReclaimResponseSchema = z.object({
  conversationIds: z.array(recordId),
});
export type MachineWorkspaceReclaimResponse = z.infer<typeof machineWorkspaceReclaimResponseSchema>;

export const machineOfflineBodySchema = z.object({ connectionId: z.string().min(1).max(64) });
export type MachineOfflineBody = z.infer<typeof machineOfflineBodySchema>;
export const machineOfflineResponseSchema = z.object({ applied: z.boolean() });
export type MachineOfflineResponse = z.infer<typeof machineOfflineResponseSchema>;

export const machineRecoverResponseSchema = z.object({
  steps: z.array(stepRecordSchema),
});
export type MachineRecoverResponse = z.infer<typeof machineRecoverResponseSchema>;

export {
  CLAIM_PAYLOAD_VERSION,
  type ClaimedStep,
  type ClaimPayloadVersion,
  claimedStepSchema,
  claimedStepV1Schema,
  claimPayloadVersionOf,
  claimPayloadVersionSchema,
  type LocalFolderActionCommand,
  type LocalMergeCommand,
  localFolderActionCommandSchema,
  localMergeCommandSchema,
  type MachineClaimBody,
  type MachineClaimResponse,
  machineClaimBodySchema,
  machineClaimResponseSchema,
};

export const localMergeInstructionSchema = z.object({
  kind: z.literal('local-merge'),
  command: localMergeCommandSchema,
});

export function parseLocalMergeInstruction(
  prompt: string | null | undefined,
): LocalMergeCommand | null {
  if (prompt == null || !prompt.startsWith('{')) return null;
  try {
    const parsed = localMergeInstructionSchema.safeParse(JSON.parse(prompt));
    return parsed.success ? parsed.data.command : null;
  } catch {
    return null;
  }
}

export const localMergeResultSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('merged'), commit: z.string().regex(/^[0-9a-f]{40}$/) }),
  z.object({ outcome: z.enum(['held', 'failed']), reason: z.string().min(1) }),
]);
export type LocalMergeResult = z.infer<typeof localMergeResultSchema>;
export const localMergeReportSchema = z.object({
  command: localMergeCommandSchema,
  result: localMergeResultSchema,
});
export type LocalMergeReport = z.infer<typeof localMergeReportSchema>;

export const plainFolderStatusSchema = z.enum([
  'merged',
  'conflict',
  'undone',
  'no-changes',
  'disabled',
  'missing-folder',
  'folder-replaced',
  'disk-full',
  'snapshot-missing',
  'partial-unknown',
]);
export type PlainFolderStatus = z.infer<typeof plainFolderStatusSchema>;

export const plainFolderStepMetaSchema = z.object({
  mode: z.enum(['isolated', 'in-place']),
  status: plainFolderStatusSchema,
  undoable: z.boolean(),
  conflictFiles: z.array(z.string()).optional(),
  reason: z.string().optional(),
});
export type PlainFolderStepMeta = z.infer<typeof plainFolderStepMetaSchema>;

export const buildChangesPlainFolderStateSchema = z.object({
  mode: z.enum(['isolated', 'in-place']),
  status: plainFolderStatusSchema,
  undoable: z.boolean(),
  undoPending: z.boolean(),
  conflictFiles: z.array(z.string()).optional(),
  error: z.string().optional(),
});
export type BuildChangesPlainFolderState = z.infer<typeof buildChangesPlainFolderStateSchema>;

export const localFolderActionInstructionSchema = z.object({
  kind: z.literal('local-folder-action'),
  command: localFolderActionCommandSchema,
});

export function parseLocalFolderActionInstruction(
  prompt: string | null | undefined,
): LocalFolderActionCommand | null {
  if (prompt == null || !prompt.startsWith('{')) return null;
  try {
    const parsed = localFolderActionInstructionSchema.safeParse(JSON.parse(prompt));
    return parsed.success ? parsed.data.command : null;
  } catch {
    return null;
  }
}

export const localFolderActionOutcomeSchema = z.enum([
  'undone',
  'merged',
  'already-undone',
  'already-merged',
  'no-changes',
  'conflict',
  'missing-folder',
  'folder-replaced',
  'disabled',
  'disk-full',
  'snapshot-missing',
  'partial-unknown',
  'failed',
]);
export type LocalFolderActionOutcome = z.infer<typeof localFolderActionOutcomeSchema>;

export const localFolderActionResultSchema = z.object({
  outcome: localFolderActionOutcomeSchema,
  commit: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  conflictFiles: z.array(z.string()).optional(),
  reason: z.string().optional(),
});
export type LocalFolderActionResult = z.infer<typeof localFolderActionResultSchema>;

export const localFolderActionReportSchema = z.object({
  command: localFolderActionCommandSchema,
  result: localFolderActionResultSchema,
});
export type LocalFolderActionReport = z.infer<typeof localFolderActionReportSchema>;

export const ACCOUNT_LOGIN_MODES = ['import', 'replace'] as const;
export const accountLoginModeSchema = z.enum(ACCOUNT_LOGIN_MODES);
export type AccountLoginMode = z.infer<typeof accountLoginModeSchema>;

const MIB = 1024 * 1024;

export const DELIVERABLE_LIMITS = {
  maxFiles: 5,
  maxTotalBytes: 50 * MIB,
  maxPageBytes: 2 * MIB,
  maxSlidesBytes: 20 * MIB,
  maxImageBytes: 10 * MIB,
  maxRowsPerClaim: 10,
  maxNameChars: 120,
  maxSkipped: 20,
} as const;

export const subscriptionQuotaWindowSchema = z.object({
  name: z.string().min(1).max(64),
  utilization: z.number().min(0).max(1),
  resetsAt: z.number().int().nullable(),
  observedAt: z.number().int().nonnegative(),
});

export const machineAntigravityUsageProbeClaimSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('host') }),
]);
export type MachineAntigravityUsageProbeClaim = z.infer<
  typeof machineAntigravityUsageProbeClaimSchema
>;

export const machineAntigravityUsageProbeResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    windows: z.array(subscriptionQuotaWindowSchema).max(32),
  }),
  z.object({
    status: z.literal('failed'),
    failure: providerFailureSchema,
  }),
]);
export type MachineAntigravityUsageProbeResult = z.infer<
  typeof machineAntigravityUsageProbeResultSchema
>;

const usageProbeConnectionId = z.string().min(1).max(64);
export const machineAntigravityUsageProbeClaimBodySchema = z.object({
  connectionId: usageProbeConnectionId,
});
export const machineAntigravityUsageProbeResultBodySchema = z.object({
  connectionId: usageProbeConnectionId,
  result: machineAntigravityUsageProbeResultSchema,
});

export const antigravityCheckIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

export const antigravityLoginIdSchema = antigravityCheckIdSchema;

export const antigravityRemoteLoginFailReasonSchema = z.enum([
  'not_installed',
  'busy',
  'invalid_url',
  'timeout',
  'cancelled',
  'spawn_failed',
  'auth_failed',
  'offline',
]);
export type AntigravityRemoteLoginFailReason = z.infer<
  typeof antigravityRemoteLoginFailReasonSchema
>;

export const oarWorkerLocalWorkspaceSchema = z.object({
  repoKind: z.literal('local'),
  projectId: recordId,
  localPath: z.string().min(1).max(4096),
  baseBranch: z.string().min(1).max(256).nullable().optional(),
  landingMode: projectLandingModeSchema.optional(),
});
export type OarWorkerLocalWorkspace = z.infer<typeof oarWorkerLocalWorkspaceSchema>;

export const oarWorkerGithubWorkspaceSchema = z.object({
  repoKind: z.literal('github'),
  projectId: recordId,
  cloneUrl: z.string().min(1).max(4096),
  baseBranch: z.string().min(1).max(256).nullable().optional(),
  landingMode: projectLandingModeSchema.optional(),
});
export type OarWorkerGithubWorkspace = z.infer<typeof oarWorkerGithubWorkspaceSchema>;

export const oarWorkerWorkspaceSchema = z.discriminatedUnion('repoKind', [
  oarWorkerLocalWorkspaceSchema,
  oarWorkerGithubWorkspaceSchema,
]);
export type OarWorkerWorkspace = z.infer<typeof oarWorkerWorkspaceSchema>;

export const oarWorkerShipSpecSchema = z.object({
  shipId: z.string().min(1).max(128),
  targetBranch: z.string().min(1).max(256),
  customInstruction: z.boolean(),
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
    runEpoch: z.number().int().positive(),
    clientMessageId: oarWorkerDispatchRequestSchema.shape.clientMessageId,
    promptOrigin: inputOriginSchema.optional(),
    appendSystemPrompt: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    secretNames: z.array(z.string().min(1).max(200)).optional(),
    model: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    accountId: z.string().min(1).max(200).optional(),
    commitIdentity: z
      .object({ name: z.string().min(1).max(200), email: z.string().min(1).max(320) })
      .optional(),
    taskTitle: z.string().min(1).max(500).optional(),
    ship: oarWorkerShipSpecSchema.optional(),
    helperPolicy: helperPolicySchema.optional(),
    disallowedTools: z.array(z.string().min(1).max(128)).max(64).optional(),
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

export function assertNoServerFilesystemPathInRemoteDispatch(
  event: MachineOarWorkerEvent,
  serverRoots: readonly (string | null | undefined)[],
): void {
  const roots = serverRoots
    .map((r) => (typeof r === 'string' ? r.trim().replace(/\/+$/, '') : ''))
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
  error: z
    .object({
      code: z.string().min(1).max(200),
      message: z.string().min(1).max(2000),
    })
    .optional(),
});
export type MachineOarSessionStatusBody = z.infer<typeof machineOarSessionStatusBodySchema>;

export const machineOarHelperAdmitRequestSchema = z.object({
  parentSessionId: recordId,
  parentRunEpoch: z.number().int().positive(),
  runtime: harnessRuntimeSchema,
  workspaceMode: helperWorkspaceModeSchema,
  model: z.string().min(1).max(300).optional(),
  name: z.string().min(1).max(200).optional(),
  task: z.string().max(100_000).optional(),
  isMeteredApiKey: z.boolean().optional(),
  meteredApproved: z.boolean().optional(),
});
export type MachineOarHelperAdmitRequest = z.infer<typeof machineOarHelperAdmitRequestSchema>;

export const machineOarHelperAdmitResponseSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('admitted'),
    helperSessionId: recordId,
    state: z.literal('active'),
    runEpoch: z.number().int().positive(),
    session: oarSessionSchema,
  }),
  z.object({
    outcome: z.literal('queued'),
    helperSessionId: recordId,
    state: z.literal('queued'),
    position: z.number().int().positive(),
    runEpoch: z.number().int().positive(),
    session: oarSessionSchema,
  }),
  z.object({
    outcome: z.literal('rejected'),
    code: z.enum(['depth_limit', 'parent_not_found', 'parent_not_running', 'needs_owner']),
    reason: z.string().min(1).max(2000),
  }),
]);
export type MachineOarHelperAdmitResponse = z.infer<typeof machineOarHelperAdmitResponseSchema>;

export const machineOarHelperWaitSlotRequestSchema = z.object({
  timeoutMs: z.number().int().min(0).max(30_000).optional(),
});
export type MachineOarHelperWaitSlotRequest = z.infer<typeof machineOarHelperWaitSlotRequestSchema>;

export const machineOarHelperWaitSlotResponseSchema = z.object({
  status: z.enum(['admitted', 'queued', 'cancelled']),
  sessionStatus: oarSessionStatusSchema.optional(),
});
export type MachineOarHelperWaitSlotResponse = z.infer<
  typeof machineOarHelperWaitSlotResponseSchema
>;

export const machineOarHelperReopenRequestSchema = z.object({
  parentSessionId: recordId,
  parentRunEpoch: z.number().int().positive(),
});
export type MachineOarHelperReopenRequest = z.infer<typeof machineOarHelperReopenRequestSchema>;

export const machineOarHelperReopenResponseSchema = z.object({
  ok: z.literal(true),
  runEpoch: z.number().int().positive(),
  session: oarSessionSchema,
});
export type MachineOarHelperReopenResponse = z.infer<typeof machineOarHelperReopenResponseSchema>;

export const machineOarHelperReportRequestSchema = z.object({
  parentSessionId: recordId,
  runEpoch: z.number().int().positive(),
  turn: z.number().int().positive(),
  outcome: helperReportOutcomeSchema,
  summary: z.string().max(100_000),
  branch: z.string().max(512).nullable().optional(),
  headSha: z.string().max(128).nullable().optional(),
  diffstat: z.string().max(50_000).nullable().optional(),
  sharedWrite: z.boolean().optional(),
  runtimeSessionId: z.string().min(1).max(512).optional(),
});
export type MachineOarHelperReportRequest = z.infer<typeof machineOarHelperReportRequestSchema>;

export const machineOarHelperReportResponseSchema = z.object({
  reportId: z.string().min(1).max(256),
  duplicate: z.boolean(),
  deliveryState: helperReportDeliveryStateSchema,
  shouldDeliverToParent: z.boolean(),
  session: oarSessionSchema,
});
export type MachineOarHelperReportResponse = z.infer<typeof machineOarHelperReportResponseSchema>;

export const browserActionSchema = z.object({
  action: z.enum(['open', 'back', 'forward', 'reload', 'tab_new', 'tab_select', 'tab_close']),
  url: z.string().max(4096).optional(),
  target: z.string().max(128).optional(),
});
export type BrowserActionBody = z.infer<typeof browserActionSchema>;

export const computerClipboardBodySchema = z.object({
  leaseId: z.string().min(1).max(200),
  text: z.string().max(262_144),
});
export type ComputerClipboardBody = z.infer<typeof computerClipboardBodySchema>;

export const manualShellRequestSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  machineId: recordId,
  sessionKey: z.string().min(1).max(256),
  cwd: z.string().min(1).max(4096).optional(),
  cols: z.number().int().min(10).max(500).optional(),
  rows: z.number().int().min(4).max(300).optional(),
  warmIdleMs: z.number().int().min(100).max(300_000),
  expiresAt: z.number().int().nonnegative(),
});
export type ManualShellRequest = z.infer<typeof manualShellRequestSchema>;

export const openManualShellBodySchema = z
  .object({
    sessionKey: z.string().max(256).optional(),
    cwd: z.string().max(4096).optional(),
    cols: z.number().int().min(10).max(500).optional(),
    rows: z.number().int().min(4).max(300).optional(),
    warmIdleMs: z.number().int().min(100).max(300_000).optional(),
  })
  .strict();
export type OpenManualShellBody = z.infer<typeof openManualShellBodySchema>;

export const machineStreamEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('wake') }),
  machineOarWorkerEventSchema,
  machineOarWorkerInputEventSchema,
  machineOarWorkerAbortEventSchema,
  machineOarWorkerDisposeEventSchema,
  machineOarWorkerStopTaskEventSchema,
  machineOarWorkerControlEventSchema,
  z.object({ type: z.literal('hello'), connectionId: z.string().min(1).max(64) }),
  z.object({ type: z.literal('shutdown') }),
  workspaceFileReadEventSchema,
  workspaceFileRawReadEventSchema,
  workspaceTestMergeEventSchema,
  machineToolCallEventSchema,
  z.object({
    type: z.literal('machine.account.login.start'),
    loginId: z.string().min(1).max(64),
    vendor: accountVendorSchema,
    label: z.string().min(1).max(120).optional(),
    accountId: z.string().min(1).max(64).optional(),
    mode: accountLoginModeSchema.optional(),
  }),
  z.object({
    type: z.literal('machine.account.login.code'),
    loginId: z.string().min(1).max(64),
    code: z.string().min(1).max(4096),
  }),
  z.object({
    type: z.literal('machine.account.login.cancel'),
    loginId: z.string().min(1).max(64),
  }),
  z.object({ type: z.literal('computer'), call: computerCallSchema }),
  z.object({ type: z.literal('computer.screen'), channel: computerScreenRequestSchema }),
  z.object({
    type: z.literal('computer.clipboard'),
    text: z.string().max(262_144),
  }),
  z.object({
    type: z.literal('browser.action'),
    requestId: z.string().uuid(),
    scopeKey: z.string().min(1).max(256),
    action: browserActionSchema,
  }),
  z.object({ type: z.literal('runtime.update'), runtime: managedUpdateRuntimeSchema }),
  z.object({
    type: z.literal('runtime.check-updates'),
    runtime: managedUpdateRuntimeSchema.optional(),
  }),
  z.object({
    type: z.literal('runtime.reconcile'),
    desiredHarnessVersions: desiredHarnessVersionsSchema.optional(),
  }),
  z.object({ type: z.literal('acp.agent.add'), agent: acpAgentSpecSchema }),
  z.object({ type: z.literal('acp.agent.remove'), agentId: z.string().min(1).max(100) }),
  z.object({ type: z.literal('machine.desktop.install') }),
  z.object({
    type: z.literal('machine.desktop.permission_settings'),
    permission: z.enum(['accessibility', 'screenRecording']).optional(),
  }),
  z.object({ type: z.literal('machine.desktop.start_driver') }),
  z.object({ type: z.literal('machine.pty.open'), channel: manualShellRequestSchema }),
  z.object({ type: z.literal('machine.pty.close'), sessionKey: z.string().min(1).max(256) }),
  machineModelCheckEventSchema,
  z.object({
    type: z.literal('machine.account.set_active'),
    vendor: accountVendorSchema,
    accountId: z.string().min(1).max(64),
    requestId: accountChangeRequestIdSchema.optional(),
  }),
  z.object({
    type: z.literal('machine.account.patch'),
    vendor: accountVendorSchema,
    accountId: z.string().min(1).max(64),
    label: z.string().min(1).max(120).optional(),
    paused: z.boolean().optional(),
    limitedUntil: z.number().int().nonnegative().nullable().optional(),
    cooldownUntil: z.number().int().nonnegative().nullable().optional(),
    quotaGroup: quotaGroupSchema.optional(),
    suspended: z.object({ appealUrl: httpsUrlSchema.optional() }).optional(),
    requestId: accountChangeRequestIdSchema.optional(),
  }),
  z.object({
    type: z.literal('machine.account.order'),
    vendor: accountVendorSchema,
    accountIds: z.array(z.string().min(1).max(64)).max(32),
    requestId: accountChangeRequestIdSchema.optional(),
  }),
  z.object({
    type: z.literal('machine.account.delete'),
    vendor: accountVendorSchema,
    accountId: z.string().min(1).max(64),
    everywhere: z.literal(true).optional(),
    requestId: accountChangeRequestIdSchema.optional(),
  }),
  z.object({ type: z.literal('machine.sync.clean_broken_symlinks') }),
  z.object({ type: z.literal('machine.accounts.refresh') }),
  ...machineAccountSyncStreamEventSchemas,
]);
export type MachineStreamEvent = z.infer<typeof machineStreamEventSchema>;

export const machineAccountLoginEventBodySchema = z
  .object({
    loginId: z.string().min(1).max(64),
    vendor: accountVendorSchema,
    state: accountLoginStateSchema,
    url: z.string().min(1).max(4096).optional(),
    userCode: z.string().min(1).max(256).optional(),
    qr: accountLoginQrSchema.optional(),
    accountId: z.string().min(1).max(64).optional(),
    error: z.string().max(1000).optional(),
  })
  .superRefine(addVendorLoginUrlIssue);
export type MachineAccountLoginEventBody = z.infer<typeof machineAccountLoginEventBodySchema>;

export const startAccountLoginBodySchema = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  accountId: z.string().trim().min(1).max(64).optional(),
  mode: accountLoginModeSchema.optional(),
});
export type StartAccountLoginBody = z.infer<typeof startAccountLoginBodySchema>;

export const submitAccountLoginCodeBodySchema = z.object({
  code: z.string().min(1).max(4096),
});
export type SubmitAccountLoginCodeBody = z.infer<typeof submitAccountLoginCodeBodySchema>;

export const machineAntigravityLoginEventBodySchema = z.discriminatedUnion('status', [
  z.object({
    loginId: antigravityLoginIdSchema,
    status: z.literal('awaiting_code'),
    authUrl: vendorLoginUrlSchema('antigravity'),
  }),
  z.object({
    loginId: antigravityLoginIdSchema,
    status: z.literal('completed'),
  }),
  z.object({
    loginId: antigravityLoginIdSchema,
    status: z.literal('failed'),
    reason: antigravityRemoteLoginFailReasonSchema,
    detail: z.string().max(400).optional(),
  }),
]);
export type MachineAntigravityLoginEventBody = z.infer<
  typeof machineAntigravityLoginEventBodySchema
>;

export const submitAntigravityMachineLoginBodySchema = z.object({
  loginId: antigravityLoginIdSchema,
  code: z.string().min(1).max(4096),
});
export type SubmitAntigravityMachineLoginBody = z.infer<
  typeof submitAntigravityMachineLoginBodySchema
>;

export const cancelAntigravityMachineLoginBodySchema = z.object({
  loginId: antigravityLoginIdSchema,
});
export type CancelAntigravityMachineLoginBody = z.infer<
  typeof cancelAntigravityMachineLoginBodySchema
>;

export const antigravityMachineLoginStartResponseSchema = z.discriminatedUnion('status', [
  z.object({
    loginId: antigravityLoginIdSchema,
    status: z.literal('awaiting_code'),
    authUrl: vendorLoginUrlSchema('antigravity'),
  }),
  z.object({
    loginId: antigravityLoginIdSchema,
    status: z.literal('failed'),
    reason: antigravityRemoteLoginFailReasonSchema,
  }),
]);
export type AntigravityMachineLoginStartResponse = z.infer<
  typeof antigravityMachineLoginStartResponseSchema
>;

export const antigravityMachineLoginOutcomeSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    loginId: antigravityLoginIdSchema,
  }),
  z.object({
    ok: z.literal(false),
    loginId: antigravityLoginIdSchema,
    reason: antigravityRemoteLoginFailReasonSchema,
  }),
]);
export type AntigravityMachineLoginOutcome = z.infer<typeof antigravityMachineLoginOutcomeSchema>;

export const machineAntigravityVerifyBodySchema = z.object({
  checkId: antigravityCheckIdSchema,
  installed: z.boolean(),
  authenticated: z.boolean(),
  timedOut: z.boolean().optional(),
  version: z.string().min(1).max(64).optional(),
  source: z.enum(['local', 'managed']).optional(),
  models: z.array(antigravityModelSchema).max(500).optional(),
  durationMs: z.number().int().nonnegative().max(300_000).optional(),
  error: z.string().max(500).optional(),
});
export type MachineAntigravityVerifyBody = z.infer<typeof machineAntigravityVerifyBodySchema>;

export const steerAnswerSchema = z.object({
  requestId: z.string().min(1),
  text: z.string(),
});
export type SteerAnswer = z.infer<typeof steerAnswerSchema>;

export const machineSteerResponseSchema = z.object({
  content: z.string().nullable(),
  answers: z.array(steerAnswerSchema).optional(),
  messageIds: z.array(z.string()).optional(),
  steerSentAt: z.number().optional(),
});
export type MachineSteerResponse = z.infer<typeof machineSteerResponseSchema>;

export const machineSteerAckBodySchema = z.object({
  answerIds: z.array(z.string().min(1)).max(100).optional(),
  via: answerDeliveryViaSchema.optional(),
  messageIds: z.array(z.string().min(1).max(128)).max(500).optional(),
  steerSentAt: z.number().optional(),
});
export type MachineSteerAckBody = z.infer<typeof machineSteerAckBodySchema>;

export const machineStopResponseSchema = z.object({
  discard: z.boolean().nullable(),
});
export type MachineStopResponse = z.infer<typeof machineStopResponseSchema>;

export const machineHeartbeatBodySchema = z.object({
  baseSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable()
    .optional(),
  harnessHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type MachineHeartbeatBody = z.infer<typeof machineHeartbeatBodySchema>;

export const machineTranscriptDeltaBodySchema = z.object({
  kind: z.literal('transcript_delta'),
  text: z.string(),
});
export type MachineTranscriptDeltaBody = z.infer<typeof machineTranscriptDeltaBodySchema>;

export const machineThinkingDeltaBodySchema = z.object({
  kind: z.literal('thinking_delta'),
  text: z.string(),
});
export type MachineThinkingDeltaBody = z.infer<typeof machineThinkingDeltaBodySchema>;

export const machineActivityBodySchema = z.object({
  kind: z.literal('activity'),
  activity: stepActivityReportSchema,
});
export type MachineActivityBody = z.infer<typeof machineActivityBodySchema>;

export const machineTranscriptRowBodySchema = z.object({
  kind: z.literal('transcript_row'),
  row: transcriptRowSchema,
  workspace: workspaceFileInstanceSchema.optional(),
});
export type MachineTranscriptRowBody = z.infer<typeof machineTranscriptRowBodySchema>;

export const machineAgentTodoBodySchema = z.object({
  kind: z.literal('agent_todo'),
  todo: agentTodoReportSchema,
});
export type MachineAgentTodoBody = z.infer<typeof machineAgentTodoBodySchema>;

export const machineBackgroundTaskBodySchema = z.object({
  kind: z.literal('bg_task'),
  task: backgroundTaskSchema,
});
export type MachineBackgroundTaskBody = z.infer<typeof machineBackgroundTaskBodySchema>;

export const machineToolBodySchema = z.union([
  toolCallRecordSchema,
  machineToolRelayBodySchema,
  machineTranscriptDeltaBodySchema,
  machineThinkingDeltaBodySchema,
  machineActivityBodySchema,
  machineTranscriptRowBodySchema,
  machineAgentTodoBodySchema,
  machineBackgroundTaskBodySchema,
]);

export const mcpConnectorEndpointSchema = z.object({
  slug: z.string(),
  transport: z.literal('http'),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
});
export type McpConnectorEndpoint = z.infer<typeof mcpConnectorEndpointSchema>;

export const machineTokenResponseSchema = z.object({
  commitIdentity: z.object({ name: z.string(), email: z.string() }).nullable().optional(),
  provider: providerConfigSchema.nullable(),
  secrets: z.record(z.string(), z.string()),
  mcpConnectors: z.array(mcpConnectorEndpointSchema).optional(),
  withheldMcp: z.array(z.string()).optional(),
  git: z
    .object({
      username: z.string(),
      password: z.string(),
      kind: z.enum(['app', 'unattributed']).optional(),
      expiresAt: z.number().int().positive().optional(),
    })
    .nullable(),
});
export type MachineTokenResponse = z.infer<typeof machineTokenResponseSchema>;

export const machineUploadUrlsBodySchema = z.object({
  files: z
    .array(
      z.object({
        name: z.string().max(DELIVERABLE_LIMITS.maxNameChars),
        size: z.number().int().min(0).optional(),
      }),
    )
    .max(8),
});
export const machineUploadUrlsResponseSchema = z.object({
  uploads: z.array(
    z.object({
      name: z.string(),
      url: z.string(),
      method: z.literal('PUT'),
      headers: z.record(z.string(), z.string()),
    }),
  ),
});

export type MachineUploadUrlsResponse = z.infer<typeof machineUploadUrlsResponseSchema>;

export const transcriptUploadSchema = z.object({
  stepId: recordId,
  messages: z.array(
    z.object({
      id: z.string(),
      role: messageRoleSchema,
      content: z.unknown(),
      createdAt: epochMs,
    }),
  ),
});
export type TranscriptUpload = z.infer<typeof transcriptUploadSchema>;

export const machineSessionResponseSchema = z.object({
  stepId: recordId,
  content: z.string(),
});
export type MachineSessionResponse = z.infer<typeof machineSessionResponseSchema>;

export const FINDINGS_ERROR_CHAR_LIMIT = 2_000;

export const QUOTA_BLOCK_REASON_MAX_CHARS = 500;

export const quotaBlockSchema = z.object({
  kind: z.enum(['quota', 'capacity']),
  providerId: z.string(),
  label: z.string().optional(),
  reason: z.string().max(QUOTA_BLOCK_REASON_MAX_CHARS),
  retryAfterMs: z.number().int().positive().optional(),
});
export type QuotaBlock = z.infer<typeof quotaBlockSchema>;

export { type StepFailureDetail, stepFailureCodeSchema, stepFailureDetailSchema };

export const machineDoneBodySchema = z.object({
  localMerge: localMergeReportSchema.optional(),
  localFolderAction: localFolderActionReportSchema.optional(),
  plainFolder: plainFolderStepMetaSchema.optional(),
  status: z.enum(['success', 'failed', 'stopped']),
  errorMessage: z.string().optional(),
  failureCode: stepFailureCodeSchema.optional(),
  failureDetail: stepFailureDetailSchema.optional(),
  sessionId: z.string().optional(),
  usage: z.array(modelUsageSchema).optional(),
  hasChanges: z.boolean().optional(),
  pushHookOutput: z.string().optional(),
  workBranchDrift: z.object({ expected: z.string().min(1), actual: z.string().min(1) }).optional(),
  commit: z.string().optional(),
  preservedCommits: z.array(z.string().regex(/^[0-9a-f]{40,64}$/)).optional(),
  gateHeadSha: z.string().optional(),
  findings: reviewVerdictSchema.optional(),
  findingsError: z.string().max(FINDINGS_ERROR_CHAR_LIMIT).optional(),
  prUrl: z.string().optional(),
  prNumber: z.number().int().optional(),
  changesDiff: z.string().optional(),
  verifyVerdict: verifyVerdictSchema.optional(),
  verifyVerdictError: z.string().max(FINDINGS_ERROR_CHAR_LIMIT).optional(),
  quotaBlock: quotaBlockSchema.optional(),
  noOutput: z.literal(true).optional(),
  skillInjectionFacts: skillInjectionFactsSchema.optional(),
  generation: z.number().int().optional(),
  unpushedCommits: z.number().int().nonnegative().nullable().optional(),
});
export type MachineDoneBody = z.infer<typeof machineDoneBodySchema>;
export const CHANGES_DIFF_MAX_BYTES = 512 * 1024;

export const machineSkillsManifestResponseSchema = z.object({
  selection: z.enum(['all', 'whitelist']),
  skills: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string().nullable(),
      dirName: z.string(),
      files: z.array(
        z.object({
          path: z.string(),
          sizeBytes: z.number().int().min(0),
          sha256: z.string().regex(/^[0-9a-f]{64}$/),
        }),
      ),
    }),
  ),
});
export type MachineSkillsManifestResponse = z.infer<typeof machineSkillsManifestResponseSchema>;

const computerSkillSummarySchema = z.object({
  name: z.string().min(1).max(64),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  modifiedAtMs: z.number().int().min(0),
  files: z
    .array(
      z.object({
        path: z.string().min(1),
        sizeBytes: z.number().int().min(0),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .min(1)
    .max(MAX_COMPUTER_SKILL_FILES),
});

export const machineComputerSkillsReportBodySchema = z.object({
  skills: z.array(computerSkillSummarySchema).max(MAX_COMPUTER_SKILLS),
});
export type MachineComputerSkillsReportBody = z.infer<typeof machineComputerSkillsReportBodySchema>;

export const machineComputerSkillsReportResponseSchema = z.object({
  upload: z.array(z.string()),
});
export type MachineComputerSkillsReportResponse = z.infer<
  typeof machineComputerSkillsReportResponseSchema
>;

export const machineComputerSkillUploadBodySchema = z.object({
  skill: computerSkillSummarySchema,
  files: z.array(z.object({ path: z.string().min(1), contentBase64: z.string() })).min(1),
});
export type MachineComputerSkillUploadBody = z.infer<typeof machineComputerSkillUploadBodySchema>;

export const machineAttachmentResponseSchema = z.object({
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().min(0),
  contentBase64: z.string(),
});
export type MachineAttachmentResponse = z.infer<typeof machineAttachmentResponseSchema>;

export const machineLocaleResponseSchema = z.object({
  locale: z.enum(['zh', 'en']),
});
export type MachineLocaleResponse = z.infer<typeof machineLocaleResponseSchema>;

export const MACHINE_WIRE_EXTENSIONS = [
  {
    method: 'POST',
    path: '/api/machine/oar/sessions',
    reason: '[design] OAR runner-created stream session metadata boundary',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/sessions/{id}/append',
    reason: '[design] OAR runner append of epoch-scoped stream records for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/questions',
    reason: '[design] OAR runner host-tool ask_user_question relay for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/approvals',
    reason: '[design] OAR runner host-tool approval relay for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/secrets',
    reason: '[design] OAR runner host-tool secret request relay for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/connectors',
    reason: '[design] OAR runner host-tool connector list lookup for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/connectors/call',
    reason: '[design] OAR runner host-tool connector invocation for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/credential',
    reason: '[design] OAR runner worker-scoped runtime credential request for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/attachments/read',
    reason: '[design] OAR runner host-tool attachment read for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/mentions/read',
    reason: '[design] OAR runner host-tool mention read for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/attachments',
    reason: '[design] OAR runner host-tool attach_file upload for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/sessions/{id}/control-result',
    reason:
      '[design] OAR runner response for session control actions (compact, contextBreakdown, setModel, setEffort, sideQuestion)',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/sessions/{id}/checkpoint',
    reason: '[design] OAR runner write of a view checkpoint for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/sessions/{id}/status',
    reason:
      '[design] OAR runner lifecycle status and native runtime session report for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/runtimes/antigravity',
    reason: '[design] OAR runner Antigravity runtime usage/auth telemetry relay',
  },
  {
    method: 'POST',
    path: '/api/machine/enroll/confirm',
    reason: '[设计] W4 #285 浏览器授权流完成面（授权页用户确认；capability=enrollId）',
  },
  {
    method: 'GET',
    path: '/api/machine/locale',
    reason: '[design] Owner locale for Runner messages outside a claim payload',
  },
  {
    method: 'POST',
    path: '/api/machine/sync',
    reason: '[design] Bidirectional Skills & MCP discovery and declarative convergence sync',
  },
  {
    method: 'POST',
    path: '/api/machine/mcp-proxy/{slug}',
    reason: '[design] Machine-authenticated HTTP MCP proxy so runners never hold OAuth credentials',
  },
  {
    method: 'POST',
    path: '/api/machine/outside-usage',
    reason: '[design] runner report of agent usage outside Cairn, by day, tool, model and project',
  },
  {
    method: 'POST',
    path: '/api/machine/offline',
    reason:
      '[design] #4596 Runner goodbye on clean shutdown: ends only the caller machine connection named by connectionId (docs/design/runner-offline-grace.md)',
  },
  {
    method: 'POST',
    path: '/api/machine/workspace-file/{requestId}',
    reason:
      '[design] Correlated runner response for a bounded read in the producing step workspace',
  },
  {
    method: 'POST',
    path: '/api/machine/workspace-test-merge/{requestId}',
    reason:
      "[design] Correlated runner answer to a test merge of a task branch with the latest base, without touching the task's working tree",
  },
  {
    method: 'POST',
    path: '/api/machine/workspace-file-raw/{requestId}',
    reason:
      '[design] Correlated runner response for a raw binary read in the producing step workspace',
  },
  {
    method: 'POST',
    path: '/api/machine/tool/{requestId}',
    reason: '[design] Correlated runner response for a machine tool call the server dispatched',
  },
  {
    method: 'POST',
    path: '/api/machine/accounts/change/{requestId}',
    reason:
      '[design] Correlated runner confirmation of an owner account change (switch, rename, pause, order, remove), so the owner sees it only once the runner applied it',
  },
  {
    method: 'POST',
    path: '/api/machine/model-check/{requestId}',
    reason:
      "[design] Correlated runner answer to one real model turn the owner asked for from a subscription's 模型 section",
  },
  {
    method: 'POST',
    path: '/api/machine/accounts/login/event',
    reason:
      '[design] unified runner account login relay lifecycle event correlated by loginId and scoped to the authenticated machine',
  },
  {
    method: 'POST',
    path: '/api/machine/accounts/sync/event',
    reason:
      '[design] Runner leg of an end-to-end sealed account sync, correlated by transferId or authorizeId and scoped to the authenticated machine',
  },
  {
    method: 'GET',
    path: '/api/machine/computer/{callId}/secrets',
    reason:
      '[design] Single-use short-lived secret grant fetch for a live browser_act submit_secret computer call (docs/design/p0-1-browser-repair-vault.md)',
  },
  {
    method: 'POST',
    path: '/api/machine/credential/bind',
    reason:
      '[design] One-time registration of the Runner device public key with the pairing token (docs/design/runner-short-lived-credentials.md)',
  },
  {
    method: 'POST',
    path: '/api/machine/credential/challenge',
    reason:
      '[design] Server-generated challenge a Runner signs with its device key (docs/design/runner-short-lived-credentials.md)',
  },
  {
    method: 'POST',
    path: '/api/machine/credential/token',
    reason:
      '[design] Exchange a signed challenge for a short-lived Runner access token (docs/design/runner-short-lived-credentials.md)',
  },
] as const;

export const machineSyncSkillFileSchema = z.object({
  path: z.string().min(1).max(300),
  content: z.string().max(262_144),
  executable: z.boolean().optional(),
});
export type MachineSyncSkillFile = z.infer<typeof machineSyncSkillFileSchema>;

export const machineDiscoveredSkillSchema = z.object({
  slug: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  description: z.string().max(1000).optional(),
  harness: z.string().min(1).max(64),
  path: z.string().min(1).max(1000),
  content: z.string().max(512_000),
  files: z.array(machineSyncSkillFileSchema).max(100).optional(),
  updatedAt: z.number().int().nonnegative().optional(),
  scope: z.enum(['global', 'project']).optional(),
});
export type MachineDiscoveredSkill = z.infer<typeof machineDiscoveredSkillSchema>;

export const machineDiscoveredMcpSchema = z.object({
  name: z.string().min(1).max(128),
  transport: z.enum(['http', 'stdio']),
  url: z.string().max(2000).optional(),
  command: z.string().max(500).optional(),
  args: z.array(z.string().max(2000)).max(200).optional(),
  env: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  harness: z.string().min(1).max(64),
  scope: z.enum(['global', 'project']).optional(),
  configPath: z.string().min(1).max(1000),
});
export type MachineDiscoveredMcp = z.infer<typeof machineDiscoveredMcpSchema>;

export const machineConnectorAvailabilityReportSchema = z.object({
  connectorId: z.string().min(1).max(128),
  available: z.boolean(),
  reason: z.string().max(500).nullable().optional(),
  tools: z.array(mcpConnectorToolSchema).max(500).optional(),
});
export type MachineConnectorAvailabilityReport = z.infer<
  typeof machineConnectorAvailabilityReportSchema
>;

export const machineGlobalInstructionsReportSchema = z.object({
  contentHash: z.string().min(1).max(128),
  content: z.string().max(512_000),
  baseHash: z.string().max(128).nullable().optional(),
  sourcePath: z.string().max(1000).optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type MachineGlobalInstructionsReport = z.infer<typeof machineGlobalInstructionsReportSchema>;

export const machineDesiredGlobalInstructionsSchema = z.object({
  content: z.string().max(512_000),
  contentHash: z.string().min(1).max(128),
  updatedAt: z.number().int().nonnegative(),
  forceApply: z.boolean().optional(),
});
export type MachineDesiredGlobalInstructions = z.infer<
  typeof machineDesiredGlobalInstructionsSchema
>;

export const machineSyncPayloadSchema = z.object({
  machineId: z.string().min(1).max(128).optional(),
  discoveredSkills: z.array(machineDiscoveredSkillSchema).max(500).optional(),
  discoveredMcpServers: z.array(machineDiscoveredMcpSchema).max(500).optional(),
  availability: z.array(machineConnectorAvailabilityReportSchema).max(500).optional(),
  globalInstructions: machineGlobalInstructionsReportSchema.nullable().optional(),
  syncHealth: machineSyncHealthSchema.optional(),
});
export type MachineSyncPayload = z.infer<typeof machineSyncPayloadSchema>;

export const machineSyncDesiredSkillSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  content: z.string(),
  files: z.array(machineSyncSkillFileSchema).max(100).optional(),
  updatedAt: z.number().int().nonnegative().optional(),
  enabled: z.boolean(),
  machineIds: z.array(z.string()).nullable().optional(),
});
export type MachineSyncDesiredSkill = z.infer<typeof machineSyncDesiredSkillSchema>;

export const machineSyncDesiredMcpSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});
export type MachineSyncDesiredMcp = z.infer<typeof machineSyncDesiredMcpSchema>;

export const machineSyncResponseSchema = z.object({
  syncRevision: z.string().min(1),
  skills: z.array(machineSyncDesiredSkillSchema),
  mcpServers: z.array(machineSyncDesiredMcpSchema),
  globalInstructions: machineDesiredGlobalInstructionsSchema.nullable().optional(),
});
export type MachineSyncResponse = z.infer<typeof machineSyncResponseSchema>;

export const MACHINE_WIRE = [
  {
    method: 'POST',
    path: '/api/machine/enroll',
    request: machineEnrollBodySchema,
    response: machineEnrollResponseSchema,
  },
  {
    method: 'POST',
    path: '/api/machine/enroll/start',
    request: machineEnrollStartBodySchema,
    response: machineEnrollStartResponseSchema,
  },
  {
    method: 'POST',
    path: '/api/machine/enroll/poll',
    request: machineEnrollPollBodySchema,
    response: machineEnrollPollResponseSchema,
  },
  { method: 'GET', path: '/api/machine/me', response: machineMeResponseSchema },
  {
    method: 'POST',
    path: '/api/machine/presence',
    request: machinePresenceBodySchema,
    response: machinePresenceResponseSchema,
  },
  { method: 'GET', path: '/api/machine/stream', response: machineStreamEventSchema },
] as const;
