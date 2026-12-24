import { z } from 'zod';
import { epochMs, recordId } from '../records/common.js';
import { coordinatorWorkspaceSchema } from './coordinator-workspace.js';
import { CAIRN_HEADERS } from './headers.js';
import { workspaceFileInstanceSchema } from './workspace-file.js';

export const COMPUTER_TOOLS = [
  'shell',
  'list_files',
  'read_file',
  'write_file',
  'attach_file',
  'stage_attachment',
  'computer_observe',
  'computer_act',
  'desktop_snapshot',
  'desktop_act',
  'open_path',
  'launch_app',
  'browser_navigate',
  'browser_snapshot',
  'browser_act',
  'browser_close_tab',
  'request_takeover',
  'user_computer_shell',
  'user_computer_observe',
  'user_computer_act',
  'user_computer_browser',
  'bash',
  'read',
  'edit',
  'write',
] as const;
const computerToolSchema = z.enum(COMPUTER_TOOLS);
export type ComputerTool = z.infer<typeof computerToolSchema>;

export const COMPUTER_REPLAY_SAFE_TOOLS: ReadonlySet<ComputerTool> = new Set([
  'list_files',
  'read_file',
  'stage_attachment',
  'computer_observe',
  'desktop_snapshot',
  'browser_snapshot',
  'user_computer_observe',
  'read',
]);

export const computerCallIdSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const COMPUTER_ACK_HEADER = CAIRN_HEADERS.computerAck;

export const computerAcknowledgementSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

export const COMPUTER_IMAGE_MAX_BASE64_CHARS = 4 * 1024 * 1024;
export const COMPUTER_IMAGES_MAX = 4;
const COMPUTER_FRAME_TEXT_MAX_CHARS = 64 * 1024;
const COMPUTER_FRAMES_PER_POST_MAX = 64;

export const computerImageSchema = z.object({
  data: z
    .string()
    .min(1)
    .max(COMPUTER_IMAGE_MAX_BASE64_CHARS)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
});
export type ComputerImage = z.infer<typeof computerImageSchema>;

export const computerCallSchema = z.object({
  callId: computerCallIdSchema,
  stepId: recordId,
  tool: computerToolSchema,
  params: z.record(z.string(), z.unknown()),
  deadlineAt: epochMs,
  scopeKey: z.string().min(1).optional(),
  browserScope: z.string().min(1).max(200).optional(),
  tabScope: z
    .string()
    .regex(/^[A-Za-z0-9_:-]{1,96}$/)
    .optional(),
  agentBrowser: z.literal('agent-browser').optional(),
  computerGrant: z.enum(['browser', 'desktop']).optional(),
  coordinatorWorkspace: coordinatorWorkspaceSchema.optional(),
});
export type ComputerCall = z.infer<typeof computerCallSchema>;

const frameSeq = z.number().int().positive();

export const LOGIN_SIGNALS = [
  'password',
  'current-password',
  'new-password',
  'one-time-code',
  'username',
  'challenge',
] as const;
const loginSignalSchema = z.enum(LOGIN_SIGNALS);
export type LoginSignal = z.infer<typeof loginSignalSchema>;
const loginFormSchema = z.object({
  signals: z.array(loginSignalSchema).min(1).max(LOGIN_SIGNALS.length),
});
export type LoginForm = z.infer<typeof loginFormSchema>;

const computerFrameSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('output'),
    seq: frameSeq,
    stream: z.enum(['stdout', 'stderr']),
    text: z.string().max(COMPUTER_FRAME_TEXT_MAX_CHARS),
  }),
  z.object({ kind: z.literal('heartbeat'), seq: frameSeq }),
  z.object({
    kind: z.literal('done'),
    seq: frameSeq,
    text: z.string().max(COMPUTER_FRAME_TEXT_MAX_CHARS),
    images: z.array(computerImageSchema).max(COMPUTER_IMAGES_MAX).optional(),
    exitCode: z.number().int().nullable().optional(),
    loginForm: loginFormSchema.optional(),
    workspace: workspaceFileInstanceSchema.optional(),
  }),
  z.object({
    kind: z.literal('error'),
    seq: frameSeq,
    message: z.string().max(4096),
    delivery: z.enum(['not_delivered', 'unknown']),
  }),
]);

const machineComputerFramesBodySchema = z.object({
  frames: z.array(computerFrameSchema).min(1).max(COMPUTER_FRAMES_PER_POST_MAX),
});
export type MachineComputerFramesBody = z.infer<typeof machineComputerFramesBodySchema>;

export const machineComputerFramesResponseSchema = z.object({
  ok: z.literal(true),
  cancelled: z.boolean(),
});
export type MachineComputerFramesResponse = z.infer<typeof machineComputerFramesResponseSchema>;

const COMPUTER_CALL_STATES = [
  'dispatched',
  'running',
  'done',
  'error',
  'interrupted',
  'cancelled',
] as const;
export type ComputerCallState = (typeof COMPUTER_CALL_STATES)[number];

export const COMPUTER_STATES = ['stopped', 'starting', 'running', 'failed'] as const;
export type ComputerState = (typeof COMPUTER_STATES)[number];

const COMPUTER_CONTROL_HOLDERS = ['none', 'bot', 'user'] as const;
export type ComputerControlHolder = (typeof COMPUTER_CONTROL_HOLDERS)[number];

const computerActivitySchema = z.object({
  inUse: z.boolean(),
  title: z.string().nullable(),
  todoId: recordId.nullable(),
  threadId: z.string().nullable(),
  at: epochMs,
});
export type ComputerActivity = z.infer<typeof computerActivitySchema>;

const computerRecordSchema = z.object({
  id: recordId,
  kind: z.enum(['orb', 'browser', 'desktop', 'machine']).default('orb'),
  scopeKey: z.string(),
  state: z.enum(COMPUTER_STATES),
  controlHolder: z.enum(COMPUTER_CONTROL_HOLDERS),
  handoffReason: z.enum(['login', 'model']).nullable(),
  machine: z.object({ id: z.string(), name: z.string(), online: z.boolean() }),
  activity: computerActivitySchema.nullable(),
});
export type ComputerRecord = z.infer<typeof computerRecordSchema>;

export const COMPUTER_BROWSER_TOOLS = [
  'browser_navigate',
  'browser_snapshot',
  'browser_act',
] as const;
type ComputerBrowserTool = (typeof COMPUTER_BROWSER_TOOLS)[number];

export function isComputerBrowserTool(name: string): name is ComputerBrowserTool {
  return (COMPUTER_BROWSER_TOOLS as readonly string[]).includes(name);
}

const browserSecretGrantItemSchema = z.strictObject({
  secretName: z.string().min(1),
  approvedOrigin: z.string().min(1),
  value: z.string().min(1),
});
export type BrowserSecretGrantItem = z.infer<typeof browserSecretGrantItemSchema>;

export const machineBrowserSecretsResponseSchema = z.strictObject({
  secrets: z.array(browserSecretGrantItemSchema),
});
export type MachineBrowserSecretsResponse = z.infer<typeof machineBrowserSecretsResponseSchema>;
