import { z } from 'zod';
import { MAX_GLOBAL_INSTRUCTIONS_BYTES } from '../contracts/global-instructions.js';
import { mcpConnectorToolSchema } from '../tools/mcp-connector.js';
import {
  MAX_COMPUTER_SKILL_FILES,
  MAX_COMPUTER_SKILLS,
  MAX_SKILL_FILE_BYTES,
  MAX_SYNC_SKILL_FILE_BYTES,
} from '../tools/skill.js';
import { machineSyncHealthSchema } from './machine.js';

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
    path: '/api/machine/oar/sessions/{id}/helpers',
    reason: '[design] OAR runner registration of a Helper session under its owned Worker session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/sessions/{id}/wait-slot',
    reason:
      '[design] OAR runner long-poll wait for a queued Helper session to acquire a concurrency slot',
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
    path: '/api/machine/oar/web-search',
    reason: '[design] OAR runner built-in multi-engine web search relay for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/web-fetch',
    reason: '[design] OAR runner anonymous SSRF-guarded web fetch relay for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/message-coordinator',
    reason: '[design] OAR runner structured Worker-to-Coordinator relay (trust=relay)',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/message-task',
    reason: '[design] OAR runner same-project sibling Worker relay (trust=relay, loop fuse)',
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
    path: '/api/machine/oar/app',
    reason: '[design] #7205 OAR runner host-tool offer_app names the web app its task made',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/watch',
    reason:
      '[design] OAR runner host-tool unified watch (timer/pr/webhook create/cancel) for its owned session',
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
    path: '/api/machine/oar/history/search',
    reason: '[design] OAR runner host-tool read-only transcript search for its owned session',
  },
  {
    method: 'POST',
    path: '/api/machine/oar/history/read',
    reason: '[design] OAR runner host-tool read-only transcript read for its owned session',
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
    path: '/api/machine/{id}/worktrees',
    reason: '[design] #6370 runner report of local worktrees and their measured disk size',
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
    path: '/api/machine/browser/ensure/{requestId}',
    reason:
      '[design] #8060 correlated runner reply after ensuring default managed app browser session',
  },
  {
    method: 'POST',
    path: '/api/machine/disk-cleanup/{requestId}',
    reason: '[design] #6437 correlated runner reply after running machine disk cleanup',
  },
  {
    method: 'POST',
    path: '/api/machine/apps',
    reason: '[design] #7205 the Runner reports the state of the web apps it runs for tasks',
  },
  {
    method: 'POST',
    path: '/api/machine/app-output/{requestId}',
    reason: '[design] #7205 correlated runner reply with the last output lines of a web app',
  },
  {
    method: 'POST',
    path: '/api/machine/watch/script/event',
    reason:
      '[design] #9148 Runner-reported script watch match/timeout/error lifecycle event scoped to the authenticated machine',
  },
  {
    method: 'POST',
    path: '/api/machine/worktrees/remove/{requestId}',
    reason: '[design] #6370 correlated runner reply after removing a requested worktree',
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
  content: z.string().max(MAX_SYNC_SKILL_FILE_BYTES),
  executable: z.boolean().optional(),
});
export type MachineSyncSkillFile = z.infer<typeof machineSyncSkillFileSchema>;

export const machineDiscoveredSkillSchema = z.object({
  slug: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  description: z.string().max(1000).optional(),
  harness: z.string().min(1).max(64),
  path: z.string().min(1).max(1000),
  content: z.string().max(MAX_SKILL_FILE_BYTES),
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
  content: z.string().max(MAX_GLOBAL_INSTRUCTIONS_BYTES),
  baseHash: z.string().max(128).nullable().optional(),
  sourcePath: z.string().max(1000).optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type MachineGlobalInstructionsReport = z.infer<typeof machineGlobalInstructionsReportSchema>;

export const machineDesiredGlobalInstructionsSchema = z.object({
  content: z.string().max(MAX_GLOBAL_INSTRUCTIONS_BYTES),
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
