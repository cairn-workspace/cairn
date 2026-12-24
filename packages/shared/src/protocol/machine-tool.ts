import { z } from 'zod';
import { machineToolNameSchema } from '../records/machine-capabilities.js';

export const machineToolCallEventSchema = z.strictObject({
  type: z.literal('machine.tool'),
  requestId: z.uuid(),
  tool: machineToolNameSchema,
  args: z.record(z.string(), z.unknown()),
  scopeKey: z.string().min(1).max(256),
});
export type MachineToolCallEvent = z.infer<typeof machineToolCallEventSchema>;

export const MACHINE_TOOL_REFUSALS = [
  'unknown_machine',
  'machine_offline',
  'tool_not_listed',
  'tool_not_ready',
  'owner_holds_control',
  'tool_failed',
  'timeout',
] as const;
export const machineToolRefusalSchema = z.enum(MACHINE_TOOL_REFUSALS);
export type MachineToolRefusalReason = z.infer<typeof machineToolRefusalSchema>;

export const machineToolResultBodySchema = z.strictObject({
  connectionId: z.string().min(1).max(64),
  result: z.discriminatedUnion('ok', [
    z.strictObject({ ok: z.literal(true), text: z.string().max(200_000) }),
    z.strictObject({
      ok: z.literal(false),
      reason: z.enum(['tool_not_ready', 'owner_holds_control', 'tool_failed']),
      message: z.string().min(1).max(4000),
    }),
  ]),
});
export type MachineToolResultBody = z.infer<typeof machineToolResultBodySchema>;

export const AGENT_BROWSER_OWNER_CONTROL_REFUSED =
  'The owner is using the agent browser right now, so browser tools are refused and nothing opened or acted. Tell the owner what you will do once they hand it back, and stop; when they tell you to go on, start from a fresh browser_snapshot.';
