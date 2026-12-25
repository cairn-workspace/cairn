import { z } from 'zod';

export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_PAIR_SCHEME = 'cairn://pair';

const base64UrlRegex = /^[A-Za-z0-9_-]+$/;
const roomIdSchema = z
  .string()
  .min(4)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const publicKeyB64Schema = z.string().min(42).max(44).regex(base64UrlRegex);
const opaquePayloadSchema = z.string().min(1).max(131_072).regex(base64UrlRegex);

export const relayWireMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('host_register'),
      roomId: roomIdSchema,
      protocolVersion: z.literal(RELAY_PROTOCOL_VERSION).default(RELAY_PROTOCOL_VERSION),
    })
    .strict(),
  z
    .object({
      type: z.literal('client_join'),
      roomId: roomIdSchema,
      protocolVersion: z.literal(RELAY_PROTOCOL_VERSION).default(RELAY_PROTOCOL_VERSION),
    })
    .strict(),
  z
    .object({
      type: z.literal('relay_frame'),
      roomId: roomIdSchema,
      payload: opaquePayloadSchema,
    })
    .strict(),
  z.object({ type: z.literal('ping'), ts: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal('pong'), ts: z.number().int().nonnegative() }).strict(),
  z
    .object({
      type: z.literal('error'),
      code: z.enum(['room_not_found', 'room_full', 'invalid_frame', 'rate_limited']),
      message: z.string().max(256),
    })
    .strict(),
]);
export type RelayWireMessage = z.infer<typeof relayWireMessageSchema>;

export const relayPairingPayloadSchema = z
  .object({
    relayUrl: z
      .string()
      .url()
      .refine((u) => u.startsWith('wss://') || u.startsWith('ws://'), {
        message: 'relayUrl must use ws:// or wss://',
      }),
    roomId: roomIdSchema,
    responderPublicKey: publicKeyB64Schema,
    environmentId: z.string().min(1).max(128),
    code: z.string().min(1).max(256),
  })
  .strict();
export type RelayPairingPayload = z.infer<typeof relayPairingPayloadSchema>;

export function buildRelayPairingLink(input: RelayPairingPayload): string {
  const valid = relayPairingPayloadSchema.parse(input);
  const params = new URLSearchParams({
    relay: valid.relayUrl,
    room: valid.roomId,
    pub: valid.responderPublicKey,
    env: valid.environmentId,
    code: valid.code,
  });
  return `${RELAY_PAIR_SCHEME}?${params.toString()}`;
}

export function parseRelayPairingLink(raw: string): RelayPairingPayload | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(`${RELAY_PAIR_SCHEME}?`)) return null;
  const query = trimmed.slice(RELAY_PAIR_SCHEME.length + 1);
  const params = new URLSearchParams(query);
  const res = relayPairingPayloadSchema.safeParse({
    relayUrl: params.get('relay') ?? '',
    roomId: params.get('room') ?? '',
    responderPublicKey: params.get('pub') ?? '',
    environmentId: params.get('env') ?? '',
    code: params.get('code') ?? '',
  });
  return res.success ? res.data : null;
}

const wssOrHttpUrlSchema = z
  .string()
  .url()
  .refine((u) => u.startsWith('https://') || u.startsWith('http://'), {
    message: 'url must use http:// or https://',
  });

const wsRelayUrlSchema = z
  .string()
  .url()
  .refine((u) => u.startsWith('wss://') || u.startsWith('ws://'), {
    message: 'relayUrl must use ws:// or wss://',
  });

export const hostPairingPayloadSchema = z
  .object({
    url: wssOrHttpUrlSchema,
    code: z.string().min(1).max(256),
    environmentId: z.string().min(1).max(128),
    relayUrl: wsRelayUrlSchema.optional(),
  })
  .strict();
export type HostPairingPayload = z.infer<typeof hostPairingPayloadSchema>;

export function buildHostPairingLink(input: HostPairingPayload): string {
  const valid = hostPairingPayloadSchema.parse(input);
  const params = new URLSearchParams({
    url: valid.url,
    code: valid.code,
    env: valid.environmentId,
  });
  if (valid.relayUrl) params.set('relay', valid.relayUrl);
  return `${RELAY_PAIR_SCHEME}?${params.toString()}`;
}

export function parseHostPairingLink(raw: string): HostPairingPayload | null {
  const trimmed = raw.trim();
  const lowerPrefix = `${RELAY_PAIR_SCHEME}?`;
  if (!trimmed.toLowerCase().startsWith(lowerPrefix)) return null;
  const query = trimmed.slice(lowerPrefix.length);
  const params = new URLSearchParams(query);
  const relayRaw = params.get('relay');
  const res = hostPairingPayloadSchema.safeParse({
    url: params.get('url') ?? '',
    code: params.get('code') ?? '',
    environmentId: params.get('env') ?? '',
    ...(relayRaw ? { relayUrl: relayRaw } : {}),
  });
  return res.success ? res.data : null;
}
