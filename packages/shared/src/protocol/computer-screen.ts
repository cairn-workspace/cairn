import { z } from 'zod';
import { epochMs, recordId } from '../records/common.js';

export const COMPUTER_SCREEN_CAP_TTL_MS = 5 * 60_000;
export const AGENT_BROWSER_IDLE_HANDBACK_MS = 5 * 60_000;
export const AGENT_BROWSER_RUNNER_OUTDATED =
  'this computer needs a Cairn update to show the live browser';
export const COMPUTER_SCREEN_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
export const COMPUTER_SCREEN_MAX_FRAME_BYTES = 1024 * 1024;
export const LAN_DIRECT_PROTOCOL_PREFIX = 'cairn-lan.';
export const computerScreenKindSchema = z.enum(['view', 'control', 'terminal', 'acts']);
export type ComputerScreenKind = z.infer<typeof computerScreenKindSchema>;
export const needsControlLease = (kind: ComputerScreenKind): boolean =>
  kind === 'control' || kind === 'terminal';
export const computerScreenSurfaceSchema = z.enum(['desktop', 'browser']);
export type ComputerScreenSurface = z.infer<typeof computerScreenSurfaceSchema>;
export const computerScreenChannelIdSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const lanDirectAdvertisedSchema = z
  .object({
    protocol: z.enum(['ws', 'wss']),
    hosts: z.array(z.string().min(1).max(255)).min(1).max(8),
    port: z.number().int().min(1).max(65535),
  })
  .strict();
export type LanDirectAdvertised = z.infer<typeof lanDirectAdvertisedSchema>;

export const lanDirectEndpointSchema = z
  .object({
    protocol: z.enum(['ws', 'wss']),
    hosts: z.array(z.string().min(1).max(255)).min(1).max(8),
    port: z.number().int().min(1).max(65535),
    path: z.string().min(1).max(200),
    token: z.string().min(32).max(256),
    expiresAt: epochMs,
    generation: z.number().int().nonnegative(),
  })
  .strict();
export type LanDirectEndpoint = z.infer<typeof lanDirectEndpointSchema>;

export const computerScreenRequestSchema = z
  .object({
    id: computerScreenChannelIdSchema,
    computerId: recordId,
    scopeKey: z.string().min(1).max(200),
    generation: z.number().int().nonnegative(),
    kind: computerScreenKindSchema,
    surface: computerScreenSurfaceSchema.optional(),
    expiresAt: epochMs,
    controlLeaseId: z.string().nullable(),
    controlFence: z.number().int().nonnegative(),
    directToken: z.string().min(32).max(256).optional(),
  })
  .strict()
  .refine((request) => !needsControlLease(request.kind) || request.controlLeaseId !== null);
export type ComputerScreenRequest = z.infer<typeof computerScreenRequestSchema>;

export const openComputerScreenSchema = z
  .object({
    kind: computerScreenKindSchema,
    leaseId: z.string().min(1).max(200).optional(),
  })
  .strict();
export type OpenComputerScreen = z.infer<typeof openComputerScreenSchema>;

export const computerControlLeaseSchema = z.object({
  leaseId: z.string().min(1).max(200),
  expiresAt: epochMs,
  controlFence: z.number().int().nonnegative(),
});
export type ComputerControlLease = z.infer<typeof computerControlLeaseSchema>;
