import { z } from 'zod';

const streamIdSchema = z.string().min(1).max(64);
const headersRecordSchema = z.record(z.string(), z.string());

export const tunnelFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('http_req_start'),
      streamId: streamIdSchema,
      method: z.string().min(1).max(16),
      path: z.string().min(1).max(8192),
      headers: headersRecordSchema,
      hasBody: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('http_req_chunk'),
      streamId: streamIdSchema,
      dataB64: z.string(),
      done: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('http_res_start'),
      streamId: streamIdSchema,
      status: z.number().int().min(100).max(599),
      headers: headersRecordSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('http_res_chunk'),
      streamId: streamIdSchema,
      dataB64: z.string(),
      done: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('stream_cancel'),
      streamId: streamIdSchema,
      reason: z.string().max(256).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('stream_error'),
      streamId: streamIdSchema,
      code: z.string().min(1).max(64),
      message: z.string().max(512),
    })
    .strict(),
  z
    .object({
      type: z.literal('tunnel_control'),
      action: z.enum(['rehandshake_required', 'revoked']),
      reason: z.string().max(256).optional(),
    })
    .strict(),
]);

export type TunnelFrame = z.infer<typeof tunnelFrameSchema>;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeTunnelFrame(frame: TunnelFrame): Uint8Array {
  return textEncoder.encode(JSON.stringify(tunnelFrameSchema.parse(frame)));
}

export function decodeTunnelFrame(bytes: Uint8Array): TunnelFrame {
  return tunnelFrameSchema.parse(JSON.parse(textDecoder.decode(bytes)));
}
