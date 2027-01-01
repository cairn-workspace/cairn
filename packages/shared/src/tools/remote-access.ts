import { z } from 'zod';
import { ATTACHMENT_MAX_BYTES } from '../protocol/attachment-token.js';
import { epochMs, recordId } from '../protocol/common.js';
import { CAIRN_HEADERS } from '../protocol/headers.js';
import { httpsUrlSchema } from './external-url.js';

export const REMOTE_DESCRIPTOR_VERSION = 1;
export const PAIRING_CODE_TTL_MS = 300_000;
export const PAIRING_CODE_CAP = 20;
export const PAIRED_DEVICE_CAP = 50;
export const DEVICE_NAME_MAX_CHARS = 80;
export const OWNER_PASSWORD_MIN_CHARS = 8;
export const OWNER_PASSWORD_MAX_CHARS = 256;
export const OWNER_PASSWORD_PATH = '/api/auth/password';
export const OWNER_PASSWORD_SETTING_PATH = '/api/remote/sign-in-password';
export const PAIR_FRAGMENT_KEY = 'pair';
export const PAIR_FRAGMENT_ENVIRONMENT_KEY = 'env';
export const PAIR_FRAGMENT_SIGNAL_KEY = 'signal';
export const PAIR_FRAGMENT_SIGNAL_TOKEN_KEY = 'sig';
export const DEVICE_TOKEN_PREFIX = 'cairn_dev_';
export const DEVICE_TOKEN_PATH = '/api/auth/device-token';
export const BROWSER_AUTH_HEADER = CAIRN_HEADERS.browserAuth;
export const BROWSER_SESSION_PATH = '/api/auth/session';
export const LOCAL_PROOF_PATH = '/api/remote/local-proof';
export const LOCAL_PROOF_PREFIX = 'cairn-local-owner:';

export function isOpenRemotePath(pathname: string): boolean {
  return (
    pathname === '/api/remote/descriptor' ||
    pathname === LOCAL_PROOF_PATH ||
    pathname === '/api/remote/pair'
  );
}

export function isBrowserAuthExempt(pathname: string): boolean {
  if (pathname.includes('%')) return false;
  return (
    !pathname.startsWith('/api/') ||
    (!pathname.startsWith('/api/machine/enroll/confirm') && pathname.startsWith('/api/machine/')) ||
    pathname === '/api/machine' ||
    pathname.startsWith('/api/webhook/') ||
    pathname === '/api/oauth/callback' ||
    pathname === '/api/auth/access' ||
    pathname === '/api/auth/clerk/config' ||
    pathname === '/api/auth/clerk' ||
    pathname === OWNER_PASSWORD_PATH ||
    isOpenRemotePath(pathname)
  );
}

export const clerkAuthConfigResponseSchema = z.object({
  enabled: z.boolean(),
  publishableKey: z.string().min(1).nullable(),
  issuer: z.string().url().nullable(),
  authenticated: z.boolean().optional(),
  passwordSet: z.boolean().optional(),
});
export type ClerkAuthConfigResponse = z.infer<typeof clerkAuthConfigResponseSchema>;

export const ownerPasswordSignInBodySchema = z
  .object({
    password: z.string().min(1).max(OWNER_PASSWORD_MAX_CHARS),
    deviceName: z.string().trim().min(1).max(DEVICE_NAME_MAX_CHARS).optional(),
  })
  .strict();
export type OwnerPasswordSignInBody = z.infer<typeof ownerPasswordSignInBodySchema>;

export const ownerPasswordSetBodySchema = z
  .object({ password: z.string().min(OWNER_PASSWORD_MIN_CHARS).max(OWNER_PASSWORD_MAX_CHARS) })
  .strict();
export type OwnerPasswordSetBody = z.infer<typeof ownerPasswordSetBodySchema>;

export const mintDeviceTokenBodySchema = z
  .object({
    name: z.string().trim().min(1).max(DEVICE_NAME_MAX_CHARS).optional(),
  })
  .strict();
export type MintDeviceTokenBody = z.infer<typeof mintDeviceTokenBodySchema>;

export interface OwnerPasswordState {
  available: boolean;
  set: boolean;
}

export const remoteDescriptorSchema = z
  .object({
    environmentId: z.string().min(1),
    version: z.literal(REMOTE_DESCRIPTOR_VERSION),
  })
  .strict();
export type RemoteDescriptor = z.infer<typeof remoteDescriptorSchema>;

export const localProofBodySchema = z
  .object({
    nonce: z.string().regex(/^[0-9a-f]{32,64}$/),
  })
  .strict();
export type LocalProofBody = z.infer<typeof localProofBodySchema>;

export const localProofResponseSchema = z
  .object({
    proof: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type LocalProofResponse = z.infer<typeof localProofResponseSchema>;

export const remoteRouteKindSchema = z.enum(['lan', 'tailnet']);
export type RemoteRouteKind = z.infer<typeof remoteRouteKindSchema>;

export const remoteRouteSchema = z.object({
  kind: remoteRouteKindSchema,
  url: z.string().url(),
});
export type RemoteRoute = z.infer<typeof remoteRouteSchema>;

const feedbackReportStatusSchema = z.enum(['sent', 'queued', 'rejected']);
export type FeedbackReportStatus = z.infer<typeof feedbackReportStatusSchema>;

export const feedbackClientContextSchema = z
  .object({
    platform: z.enum(['win32', 'darwin', 'linux']),
    arch: z.string().trim().min(1).max(32),
    osVersion: z.string().trim().max(64).optional(),
    appVersion: z.string().trim().max(64).optional(),
    channel: z.string().trim().max(32).optional(),
  })
  .strict();
export type FeedbackClientContext = z.infer<typeof feedbackClientContextSchema>;

export const FEEDBACK_MAX_ATTACHMENTS = 5;
export const FEEDBACK_MAX_ATTACHMENT_BYTES = ATTACHMENT_MAX_BYTES;
export const FEEDBACK_MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export const feedbackAttachmentKindSchema = z.enum(['image', 'video', 'file']);
export type FeedbackAttachmentKind = z.infer<typeof feedbackAttachmentKindSchema>;

export const feedbackAttachmentSchema = z
  .object({
    attachmentId: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[A-Za-z0-9_.:-]+$/)
      .optional(),
    fileName: z.string().trim().min(1).max(200),
    mimeType: z.string().trim().min(1).max(120),
    sizeBytes: z.number().int().min(1).max(FEEDBACK_MAX_ATTACHMENT_BYTES),
    kind: feedbackAttachmentKindSchema,
    url: httpsUrlSchema.max(500).optional(),
  })
  .strict();
export type FeedbackAttachment = z.infer<typeof feedbackAttachmentSchema>;

export const feedbackSubmitBodySchema = z
  .object({
    message: z.string().trim().min(1).max(4000),
    route: z.string().trim().max(200).optional(),
    errorSummary: z.string().trim().max(400).optional(),
    includeLogs: z.boolean().optional(),
    reportId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_.:-]{6,80}$/)
      .optional(),
    clientContext: feedbackClientContextSchema.optional(),
    clientLogs: z.string().max(16_000).optional(),
    attachments: z.array(feedbackAttachmentSchema).max(FEEDBACK_MAX_ATTACHMENTS).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (!val.attachments || val.attachments.length === 0) return;
    let total = 0;
    for (const att of val.attachments) total += att.sizeBytes;
    if (total > FEEDBACK_MAX_TOTAL_ATTACHMENT_BYTES) {
      ctx.addIssue({
        code: 'custom',
        path: ['attachments'],
        message: `Total attachment size exceeds ${FEEDBACK_MAX_TOTAL_ATTACHMENT_BYTES} bytes`,
      });
    }
  });
export type FeedbackSubmitBody = z.infer<typeof feedbackSubmitBodySchema>;

export const feedbackSubmitResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string().min(1),
  reportId: z.string().min(1).optional(),
  status: feedbackReportStatusSchema.optional(),
  issueNumber: z.number().int().positive().nullable().optional(),
  issueUrl: z.string().url().nullable().optional(),
});
export type FeedbackSubmitResponse = z.infer<typeof feedbackSubmitResponseSchema>;

export const feedbackStatusResponseSchema = z.object({
  reportId: z.string().min(1),
  status: feedbackReportStatusSchema,
  issueUrl: z.string().url().nullable(),
  issueNumber: z.number().int().positive().nullable(),
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.number().int().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type FeedbackStatusResponse = z.infer<typeof feedbackStatusResponseSchema>;

export const feedbackLogsResponseSchema = z.object({
  logs: z.string(),
  sanitized: z.literal(true),
});
export type FeedbackLogsResponse = z.infer<typeof feedbackLogsResponseSchema>;

export const remoteRoutesResponseSchema = z.object({
  environmentId: z.string().min(1),
  routes: z.array(remoteRouteSchema),
});
export type RemoteRoutesResponse = z.infer<typeof remoteRoutesResponseSchema>;

export const tailscaleAccessStateSchema = z.enum([
  'not-installed',
  'not-connected',
  'needs-operator',
  'needs-https',
  'occupied',
  'off',
  'verifying',
  'unreachable',
  'ready',
]);
export type TailscaleAccessState = z.infer<typeof tailscaleAccessStateSchema>;

export const tailscaleAccessSchema = z.object({
  state: tailscaleAccessStateSchema,
  url: z.string().url().nullable(),
  consentUrl: httpsUrlSchema.nullable(),
});
export type TailscaleAccess = z.infer<typeof tailscaleAccessSchema>;

export const tailnetReadinessSchema = z.enum(['ready', 'needs-ssh', 'offline', 'unsupported']);
export type TailnetReadiness = z.infer<typeof tailnetReadinessSchema>;

export const tailnetPeerReasonSchema = z.enum([
  'ready',
  'offline',
  'key-expired',
  'linux-no-ssh',
  'macos-no-ssh',
  'windows',
  'mobile',
  'unsupported-os',
  'unreachable',
]);
export type TailnetPeerReason = z.infer<typeof tailnetPeerReasonSchema>;

export const tailnetPeerSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(253),
  os: z.string().min(1).max(32),
  address: z.string().min(1).max(253).nullable().optional(),
  online: z.boolean(),
  lastSeen: epochMs.nullable(),
  sshHostKeys: z.array(z.string().max(512)).max(8),
  readiness: tailnetReadinessSchema,
  reason: tailnetPeerReasonSchema,
  enrolledMachineId: recordId.nullable(),
});
export type TailnetPeer = z.infer<typeof tailnetPeerSchema>;

export const runnerBootstrapStatusSchema = z.enum([
  'installing',
  'enrolling',
  'starting',
  'online',
  'failed',
  'cancelled',
  'interrupted',
]);
export type RunnerBootstrapStatus = z.infer<typeof runnerBootstrapStatusSchema>;

export const runnerBootstrapStepSchema = z.enum(['installing', 'enrolling', 'starting']);
export type RunnerBootstrapStep = z.infer<typeof runnerBootstrapStepSchema>;

export const runnerBootstrapErrorKindSchema = z.enum([
  'host-key-unknown',
  'host-key-changed',
  'auth-refused',
  'check-mode',
  'no-node',
  'network-unreachable',
  'enrollment-expired',
  'remote-command',
  'unsupported-platform',
  'cancelled',
  'interrupted',
]);
export type RunnerBootstrapErrorKind = z.infer<typeof runnerBootstrapErrorKindSchema>;

export const runnerBootstrapJobSchema = z.object({
  id: recordId,
  peerId: z.string().min(1).max(128),
  peerName: z.string().min(1).max(253),
  os: z.string().min(1).max(32),
  status: runnerBootstrapStatusSchema,
  step: runnerBootstrapStepSchema,
  errorKind: runnerBootstrapErrorKindSchema.nullable(),
  message: z.string().max(500).nullable(),
  consentUrl: httpsUrlSchema.nullable(),
  installPath: z.string().max(512).nullable(),
  version: z.string().max(64).nullable(),
  service: z.string().max(32).nullable(),
  machineId: recordId.nullable(),
  enrollmentId: z.string().min(1).max(128).nullable(),
  loginUser: z.string().min(1).max(64),
  createdAt: epochMs,
  updatedAt: epochMs,
});
export type RunnerBootstrapJob = z.infer<typeof runnerBootstrapJobSchema>;

export const tailnetDiscoverySchema = z.object({
  state: z.enum(['not-installed', 'not-connected', 'unavailable', 'ready']),
  peers: z.array(tailnetPeerSchema),
  jobs: z.array(runnerBootstrapJobSchema),
});
export type TailnetDiscovery = z.infer<typeof tailnetDiscoverySchema>;

const tailnetLoginUserSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/);

export const tailnetBootstrapStartBodySchema = z
  .object({
    peerId: z.string().min(1).max(128),
    loginUser: tailnetLoginUserSchema.optional(),
  })
  .strict();
export type TailnetBootstrapStartBody = z.infer<typeof tailnetBootstrapStartBodySchema>;

export const deviceNameSchema = z.string().trim().min(1).max(DEVICE_NAME_MAX_CHARS);

export const pairingCodeResponseSchema = z.object({
  code: z.string().min(1),
  expiresAt: epochMs,
  environmentId: z.string().min(1),
  serverUrl: z.string().url().nullable().optional(),
  routes: z.array(remoteRouteSchema).optional(),
  hostPairingLink: z.string().min(1).nullable().optional(),
});
export type PairingCodeResponse = z.infer<typeof pairingCodeResponseSchema>;

export const pairBodySchema = z
  .object({
    code: z.string().min(1).max(256),
    name: deviceNameSchema,
    environmentId: z.string().min(1).optional(),
  })
  .strict();
export type PairBody = z.infer<typeof pairBodySchema>;

export const pairResponseSchema = z.object({
  token: z.string().min(1),
  deviceId: recordId,
  environmentId: z.string().min(1),
});
export type PairResponse = z.infer<typeof pairResponseSchema>;

export const pairedDeviceSchema = z.object({
  id: recordId,
  name: z.string(),
  masked: z.string(),
  createdAt: epochMs,
  lastSeenAt: epochMs.nullable(),
  current: z.boolean().optional(),
});
export type PairedDevice = z.infer<typeof pairedDeviceSchema>;

export function maskDeviceToken(plaintext: string): string {
  return `${plaintext.slice(0, DEVICE_TOKEN_PREFIX.length + 6)}…`;
}

const LOOPBACK_IPV4 = /^127(?:\.\d{1,3}){3}$/;

// A page gets the clipboard, notifications and the microphone only in a secure context: https, or http on this
// computer (localhost, *.localhost, 127.0.0.0/8, [::1]). A host address another device or the desktop app opens is one
// of those; plain http to another computer is not.
export function isSecureHostOrigin(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol !== 'http:') return false;
  const host = parsed.hostname;
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    LOOPBACK_IPV4.test(host)
  );
}

export interface ParsedPairFragment {
  code: string;
  environmentId: string;
  signal?: string;
  signalToken?: string;
}

export function pairingLink(input: {
  origin: string;
  code: string;
  environmentId: string;
  signal?: string | null;
  sig?: string | null;
}): string {
  const fragment = new URLSearchParams({
    [PAIR_FRAGMENT_KEY]: input.code,
    [PAIR_FRAGMENT_ENVIRONMENT_KEY]: input.environmentId,
  });
  const signal = input.signal?.trim() ?? '';
  if (signal !== '') {
    fragment.set(PAIR_FRAGMENT_SIGNAL_KEY, signal);
    const sig = input.sig?.trim() ?? '';
    if (sig !== '') fragment.set(PAIR_FRAGMENT_SIGNAL_TOKEN_KEY, sig);
  }
  return `${input.origin}/app#${fragment.toString()}`;
}

export function parsePairFragment(hash: string): ParsedPairFragment | null {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const code = params.get(PAIR_FRAGMENT_KEY);
  const environmentId = params.get(PAIR_FRAGMENT_ENVIRONMENT_KEY);
  if (code === null || code === '' || environmentId === null || environmentId === '') return null;
  const rawSignal = params.get(PAIR_FRAGMENT_SIGNAL_KEY)?.trim() ?? '';
  const rawToken = params.get(PAIR_FRAGMENT_SIGNAL_TOKEN_KEY)?.trim() ?? '';
  return {
    code,
    environmentId,
    ...(rawSignal !== '' ? { signal: rawSignal } : {}),
    ...(rawToken !== '' ? { signalToken: rawToken } : {}),
  };
}

export const networkRouteModeSchema = z.enum(['private', 'direct']);
export type NetworkRouteMode = z.infer<typeof networkRouteModeSchema>;

export const iceServerConfigSchema = z
  .object({
    urls: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
    username: z.string().optional(),
    credential: z.string().optional(),
  })
  .strict();
export type IceServerConfig = z.infer<typeof iceServerConfigSchema>;

export const webrtcConfigResponseSchema = z.object({
  enabled: z.boolean(),
  signalUrl: z.string().nullable(),
  routeMode: networkRouteModeSchema,
  protocolVersion: z.number().int().positive(),
  minProtocolVersion: z.number().int().positive(),
  iceServers: z.array(iceServerConfigSchema),
  relayRequired: z.boolean(),
  paired: z.boolean(),
  hostOnline: z.boolean(),
  activePeers: z.number().int().nonnegative(),
});
export type WebRtcConfigResponse = z.infer<typeof webrtcConfigResponseSchema>;

export function isWebSocketSignalUrl(signalUrl: string | null | undefined): boolean {
  return (
    typeof signalUrl === 'string' &&
    (signalUrl.startsWith('ws://') || signalUrl.startsWith('wss://'))
  );
}
