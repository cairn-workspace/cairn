import { type MachineToolResultBody, machineToolResultBodySchema } from '@cairn/shared';
import type { MachineWakeHub } from './machine-wake-hub.js';

type MachineToolHub = Pick<
  MachineWakeHub,
  'connectionId' | 'isConnected' | 'onDisconnect' | 'sendToMachine'
>;

export function acceptMachineToolResult(
  hub: MachineToolHub,
  machineId: string,
  _requestId: string,
  body: MachineToolResultBody,
): boolean {
  const parsed = machineToolResultBodySchema.safeParse(body);
  if (!parsed.success) return false;
  if (hub.connectionId(machineId) !== parsed.data.connectionId) {
    return false;
  }
  return false;
}
