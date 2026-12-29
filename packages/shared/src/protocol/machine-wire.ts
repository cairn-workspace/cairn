import { z } from 'zod';
import { modelUsageSchema, providerConfigSchema, toolCallRecordSchema } from '../agent-backend.js';
import { backgroundTaskSchema } from '../background-task.js';
import { MACHINE_DEVICE_KEY_PATTERN, MACHINE_TOKEN_PATTERN } from '../brand.js';
import { CLIENT_ERROR_CODES } from '../error-codes.js';
import { addVendorLoginUrlIssue, httpsUrlSchema, vendorLoginUrlSchema } from '../external-url.js';
import { desiredHarnessVersionsSchema } from '../harness-desired-state.js';
import { acpAgentSpecSchema } from '../oar-harnesses.js';
import { epochMs, recordId } from '../records/common.js';
import {
  hostKeySchema,
  machineGoodbyeReasonSchema,
  machineRecordSchema,
  machineSyncHealthSchema,
} from '../records/machine.js';
import {
  antigravityModelSchema,
  GITHUB_PUSH_MAX_REPOS,
  quotaGroupSchema,
} from '../records/machine-capabilities.js';
import {
  answerDeliveryViaSchema,
  messageRoleSchema,
  transcriptRowSchema,
} from '../records/message.js';
import { claudeCodeReportSchema, managedUpdateRuntimeSchema } from '../records/model-source.js';
import { providerFailureSchema } from '../records/provider.js';
import { reviewVerdictSchema } from '../records/review.js';
import { accountLoginQrSchema, accountVendorSchema } from '../records/runner-accounts.js';
import { stepActivityReportSchema, stepRecordSchema } from '../records/step.js';
import { verifyVerdictSchema } from '../records/verify.js';
import { skillInjectionFactsSchema } from '../skill-injection-check.js';
import {
  type StepFailureDetail,
  stepFailureCodeSchema,
  stepFailureDetailSchema,
} from '../task-failure.js';
import {
  accountChangeRequestIdSchema,
  machineAccountChangeStreamEventSchemas,
} from './account-change-wire.js';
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
import { machineDiskCleanupEventSchema } from './disk-cleanup-wire.js';
import { machineJsonSchema } from './executor.js';
import { machineToolCallEventSchema } from './machine-tool.js';
import {
  machineOarWorkerAbortEventSchema,
  machineOarWorkerControlEventSchema,
  machineOarWorkerDisposeEventSchema,
  machineOarWorkerEventSchema,
  machineOarWorkerInputEventSchema,
  machineOarWorkerStopTaskEventSchema,
} from './machine-wire-oar.js';
import { machineModelCheckEventSchema } from './model-check-wire.js';
import { accountLoginStateSchema } from './sse.js';
import { machineAppStreamEventSchemas } from './task-app-wire.js';
import {
  machineSpeechModelEventSchema,
  machineTranscribeOpenEventSchema,
} from './transcribe-wire.js';
import { workspaceFileInstanceSchema, workspaceFileReadEventSchema } from './workspace-file.js';
import { workspaceTestMergeEventSchema } from './workspace-test-merge.js';
import { machineWorktreesRemoveEventSchema } from './worktrees-wire.js';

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
export const MAX_CLIPBOARD_TEXT_BYTES = 262_144;
export const MAX_BROWSER_FILECHOOSER_FILES = 10;
export const MAX_BROWSER_FILECHOOSER_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_BROWSER_FILECHOOSER_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_BROWSER_FILECHOOSER_BASE64_BYTES =
  4 * Math.ceil(MAX_BROWSER_FILECHOOSER_FILE_BYTES / 3);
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
      .enum([
        CLIENT_ERROR_CODES.sessionClosed,
        CLIENT_ERROR_CODES.staleRunEpoch,
        'stopping',
        'foreign',
        'duplicate',
      ])
      .optional(),
  }),
  z.object({
    type: z.literal('accept_terminal'),
    sessionId: recordId,
    runEpoch: z.number().int().positive(),
  }),
]);
export type MachinePresenceAction = z.infer<typeof machinePresenceActionSchema>;

export const runnerUpdatePolicySchema = z.enum(['drain', 'background']);
export type RunnerUpdatePolicy = z.infer<typeof runnerUpdatePolicySchema>;

export const runnerUpdateRequestBodySchema = z.object({
  targetVersion: z.string().min(1).max(64).optional(),
  updatePolicy: runnerUpdatePolicySchema.optional(),
  keepTerminals: z.boolean().optional(),
});

export const runnerUpdateAllRequestBodySchema = z.object({
  machineIds: z.array(recordId).max(64).optional(),
  maxConcurrency: z.number().int().min(1).max(8).optional(),
  targetVersion: z.string().min(1).max(64).optional(),
  updatePolicy: runnerUpdatePolicySchema.optional(),
  keepTerminals: z.boolean().optional(),
  stopOnFailure: z.boolean().optional(),
});

export const machinePresenceResponseSchema = machineOkResponseSchema.extend({
  githubRepos: z.array(z.string().min(3).max(200)).max(GITHUB_PUSH_MAX_REPOS).optional(),
  update: z
    .object({
      targetVersion: z.string().min(1).max(64),
      required: z.boolean().optional(),
      updatePolicy: runnerUpdatePolicySchema.optional(),
    })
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
  archivedProjectIds: z.array(recordId).optional(),
});
export type MachineWorkspaceReclaimResponse = z.infer<typeof machineWorkspaceReclaimResponseSchema>;

export const machineOfflineBodySchema = z.object({
  connectionId: z.string().min(1).max(64),
  reason: machineGoodbyeReasonSchema.optional(),
});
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

export const ACCOUNT_LOGIN_MODES = ['import', 'replace', 'web_quota'] as const;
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

export const browserActionSchema = z.object({
  action: z.enum(['open', 'back', 'forward', 'reload', 'tab_new', 'tab_select', 'tab_close']),
  url: z.string().max(4096).optional(),
  target: z.string().max(128).optional(),
});
export type BrowserActionBody = z.infer<typeof browserActionSchema>;

export const machineBrowserEnsureResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), session: z.string().min(1).max(128) }),
  z.object({ ok: z.literal(false), error: z.string().min(1).max(1000) }),
]);
export type MachineBrowserEnsureResult = z.infer<typeof machineBrowserEnsureResultSchema>;

export const machineBrowserEnsureReplySchema = z.object({
  connectionId: z.string().min(1),
  result: machineBrowserEnsureResultSchema,
});
export type MachineBrowserEnsureReply = z.infer<typeof machineBrowserEnsureReplySchema>;

export const computerClipboardBodySchema = z.object({
  leaseId: z.string().min(1).max(200),
  text: z.string().max(MAX_CLIPBOARD_TEXT_BYTES),
});
export type ComputerClipboardBody = z.infer<typeof computerClipboardBodySchema>;

export const browserFileChooserFileSchema = z
  .object({
    name: z.string().min(1).max(255),
    mimeType: z.string().max(200).optional(),
    contentBase64: z.string().max(MAX_BROWSER_FILECHOOSER_BASE64_BYTES),
  })
  .strict();
export type BrowserFileChooserFile = z.infer<typeof browserFileChooserFileSchema>;

export const browserFileChooserBodySchema = z
  .object({
    leaseId: z.string().min(1).max(200),
    requestId: z.string().min(1).max(128),
    canceled: z.boolean().optional(),
    files: z.array(browserFileChooserFileSchema).max(MAX_BROWSER_FILECHOOSER_FILES).optional(),
  })
  .strict();
export type BrowserFileChooserBody = z.infer<typeof browserFileChooserBodySchema>;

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
    text: z.string().max(MAX_CLIPBOARD_TEXT_BYTES),
  }),
  z.object({
    type: z.literal('browser.action'),
    requestId: z.string().uuid(),
    scopeKey: z.string().min(1).max(256),
    action: browserActionSchema,
  }),
  z.object({
    type: z.literal('browser.ensure'),
    requestId: z.string().min(1).max(128),
    scopeKey: z.string().min(1).max(256),
  }),
  z.object({
    type: z.literal('browser.filechooser.respond'),
    requestId: z.string().min(1).max(128),
    scopeKey: z.string().min(1).max(256),
    canceled: z.boolean().optional(),
    files: z.array(browserFileChooserFileSchema).max(MAX_BROWSER_FILECHOOSER_FILES).optional(),
  }),
  z.object({ type: z.literal('runtime.update'), runtime: managedUpdateRuntimeSchema }),
  z.object({
    type: z.literal('runner.update'),
    targetVersion: z.string().min(1).max(64),
    updatePolicy: runnerUpdatePolicySchema.optional(),
    batchId: z.string().min(1).max(64).optional(),
    keepTerminals: z.boolean().optional(),
  }),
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
  machineTranscribeOpenEventSchema,
  machineSpeechModelEventSchema,
  machineModelCheckEventSchema,
  machineWorktreesRemoveEventSchema,
  machineDiskCleanupEventSchema,
  ...machineAppStreamEventSchemas,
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
  ...machineAccountChangeStreamEventSchemas,
  z.object({ type: z.literal('machine.accounts.refresh') }),
  z.object({
    type: z.literal('machine.account.ensure_quota_fresh'),
    vendor: z.enum(['antigravity', 'doubao']).optional(),
    trigger: z.enum(['panel_open', 'workbench_visible', 'tray_open', 'manual_refresh']).optional(),
    accountIds: z.array(z.string().min(1)).max(64).optional(),
  }),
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
    identity: z.string().min(1).max(200).optional(),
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

export * from './machine-wire-oar.js';
export * from './machine-wire-sync.js';
