import { z } from 'zod';

export const IM_CONNECTION_STATUSES = [
  'connecting',
  'ready',
  'degraded',
  'expired',
  'error',
] as const;
export type ImConnectionStatus = (typeof IM_CONNECTION_STATUSES)[number];

export const IM_PLATFORMS = ['wechat', 'slack'] as const;
export type ImPlatform = (typeof IM_PLATFORMS)[number];

export const IM_TRANSCRIPT_ROW_PREFIX = 'im-';

export function imTranscriptRowId(platform: ImPlatform, stepId: string, seq = 1): string {
  return `${IM_TRANSCRIPT_ROW_PREFIX}${platform}-${stepId}${seq > 1 ? `-${seq}` : ''}`;
}

const IM_TRANSCRIPT_ROW_RE = new RegExp(`^${IM_TRANSCRIPT_ROW_PREFIX}(${IM_PLATFORMS.join('|')})-`);

export function imPlatformOfTranscriptRow(id: string): ImPlatform | null {
  const match = IM_TRANSCRIPT_ROW_RE.exec(id);
  return match === null ? null : (match[1] as ImPlatform);
}

export const IM_PAIRING_REQUEST_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type ImPairingRequestStatus = (typeof IM_PAIRING_REQUEST_STATUSES)[number];

export const IM_SEND_FAILURE_REASONS = ['wechat-needs-inbound', 'platform-refused'] as const;
export type ImSendFailureReason = (typeof IM_SEND_FAILURE_REASONS)[number];

export const imPairedSenderSchema = z.object({
  id: z.string().min(1),
  name: z.string().nullable(),
  chatKey: z.string().nullable(),
  addedAt: z.number().int(),
  access: z.enum(['owner', 'dm']).optional(),
});
export type ImPairedSender = z.infer<typeof imPairedSenderSchema>;

export const imConnectionRecordSchema = z.object({
  id: z.string(),
  platform: z.enum(IM_PLATFORMS),
  accountLabel: z.string().nullable(),
  status: z.enum(IM_CONNECTION_STATUSES),
  statusDetail: z.string().nullable(),
  pairedSenders: z.array(imPairedSenderSchema),
  lastSendError: z.string().nullable(),
  lastSendErrorReason: z.enum(IM_SEND_FAILURE_REASONS).nullable(),
  createdAt: z.number().int(),
});
export type ImConnectionRecord = z.infer<typeof imConnectionRecordSchema>;

export const imPairingRequestRecordSchema = z.object({
  id: z.string(),
  connId: z.string(),
  platform: z.enum(IM_PLATFORMS),
  senderId: z.string(),
  senderName: z.string().nullable(),
  chatKey: z.string(),
  status: z.enum(IM_PAIRING_REQUEST_STATUSES),
  requestedAt: z.number().int(),
  decidedAt: z.number().int().nullable(),
});
export type ImPairingRequestRecord = z.infer<typeof imPairingRequestRecordSchema>;

export const imSlackConnectBodySchema = z
  .object({
    appToken: z.string().min(1).max(256),
    botToken: z.string().min(1).max(256),
  })
  .strict();
export type ImSlackConnectBody = z.infer<typeof imSlackConnectBodySchema>;

export const IM_INBOUND_TEXT_MAX_CHARS = 64 * 1024;
export const IM_INBOUND_FILES_LIMIT = 8;
export const IM_INBOUND_FILE_MAX_BYTES = 10 * 1024 * 1024;

export const imInboundFileSchema = z.object({
  name: z.string().min(1).max(256),
  mimeType: z.string().max(256).nullable(),
  dataBase64: z
    .string()
    .max(Math.ceil((IM_INBOUND_FILE_MAX_BYTES / 3) * 4) + 64)
    .nullable(),
});
export type ImInboundFileBody = z.infer<typeof imInboundFileSchema>;

export const imInboundChatSchema = z.object({
  key: z.string().min(1).max(512),
  kind: z.enum(['direct', 'group']),
  title: z.string().max(512).nullable(),
});

export const imInboundSenderSchema = z.object({
  id: z.string().min(1).max(512),
  name: z.string().max(512).nullable(),
});

export const imInboundMessageSchema = z.object({
  chat: imInboundChatSchema,
  sender: imInboundSenderSchema,
  text: z.string().max(IM_INBOUND_TEXT_MAX_CHARS),
  images: z.array(imInboundFileSchema).max(IM_INBOUND_FILES_LIMIT),
  files: z.array(imInboundFileSchema).max(IM_INBOUND_FILES_LIMIT),
  messageId: z.string().min(1).max(256),
  mentioned: z.boolean(),
});
export type ImInboundMessageBody = z.infer<typeof imInboundMessageSchema>;

export const imInboundActionSchema = z.object({
  chat: imInboundChatSchema,
  sender: imInboundSenderSchema,
  value: z.string().min(1).max(256),
  messageId: z.string().min(1).max(256),
});
export type ImInboundActionBody = z.infer<typeof imInboundActionSchema>;

export const imWechatLoginStartSchema = z.object({
  loginId: z.string().min(1),
  qr: z.string().optional(),
  expiresAt: z.number().int(),
});
export type ImWechatLoginStart = z.infer<typeof imWechatLoginStartSchema>;

export const imWechatLoginPollSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }),
  z.object({ status: z.literal('expired') }),
  z.object({ status: z.literal('done'), connection: imConnectionRecordSchema }),
]);
export type ImWechatLoginPoll = z.infer<typeof imWechatLoginPollSchema>;

export const IM_DIAGNOSTIC_EVENT_KINDS = [
  'status',
  'inbound',
  'action',
  'react_error',
  'typing_error',
  'outbound_ok',
  'outbound_error',
] as const;
export type ImDiagnosticEventKind = (typeof IM_DIAGNOSTIC_EVENT_KINDS)[number];

export const imDiagnosticEventSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  connId: z.string(),
  platform: z.enum(IM_PLATFORMS),
  kind: z.enum(IM_DIAGNOSTIC_EVENT_KINDS),
  status: z.enum(IM_CONNECTION_STATUSES).nullable(),
  detail: z.string().nullable(),
  at: z.number().int(),
});
export type ImDiagnosticEvent = z.infer<typeof imDiagnosticEventSchema>;

export const imDiagnosticsResponseSchema = z.object({
  events: z.array(imDiagnosticEventSchema),
});
export type ImDiagnosticsResponse = z.infer<typeof imDiagnosticsResponseSchema>;
