import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  type DaemonJson,
  daemonJsonSchema,
  type MachineJson,
  machineJsonSchema,
} from '@cairn/shared';
import { writePrivateFile } from './private-fs.js';

export interface StatePaths {
  home: string;
  machineJson: string;
  deviceJson: string;
  daemonJson: string;
  daemonLog: string;
  devinModelsJson: string;
  outboxDir: string;
  chatSessionsDir: string;
  agentRuntimeDir: string;
  workspacesDir: string;
  teamSkillsCacheDir: string;
  stepAttachmentsDir: string;
  plansDir: string;
  credsDir: string;
}

export function statePaths(home: string, workspacesDir?: string): StatePaths {
  return {
    home,
    machineJson: join(home, 'machine.json'),
    deviceJson: join(home, 'device.json'),
    daemonJson: join(home, 'daemon.json'),
    daemonLog: join(home, 'daemon.log'),
    devinModelsJson: join(home, 'devin-models.json'),
    outboxDir: join(home, 'outbox'),
    chatSessionsDir: join(home, 'chat-sessions'),
    agentRuntimeDir: join(home, 'homes', 'pi'),
    workspacesDir: workspacesDir ?? join(home, 'workspaces'),
    teamSkillsCacheDir: join(home, 'team-skills'),
    stepAttachmentsDir: join(home, 'step-attachments'),
    plansDir: join(home, 'plans'),
    credsDir: join(home, 'creds'),
  };
}

function readJsonOr(path: string): unknown | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

export function loadMachineJson(paths: StatePaths): MachineJson | null {
  const raw = readJsonOr(paths.machineJson);
  if (raw === null) return null;
  const parsed = machineJsonSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function rotatedPairingToken(
  paths: StatePaths,
  machineId: string,
  inUse: string | undefined,
): string | undefined {
  const onDisk = loadMachineJson(paths);
  if (onDisk === null || onDisk.machineId !== machineId) return undefined;
  const token = onDisk.token;
  if (token === undefined || token === '' || token === inUse) return undefined;
  return token;
}

export function saveMachineJson(paths: StatePaths, value: MachineJson): void {
  machineJsonSchema.parse(value);
  writePrivateFile(paths.machineJson, `${JSON.stringify(value, null, 2)}\n`);
}

export function forgetMachine(paths: StatePaths): boolean {
  if (!existsSync(paths.machineJson)) return false;
  rmSync(paths.machineJson);
  return true;
}

export function writeDaemonJson(paths: StatePaths, value: DaemonJson): void {
  daemonJsonSchema.parse(value);
  writePrivateFile(paths.daemonJson, `${JSON.stringify(value, null, 2)}\n`);
}

export function loadDaemonJson(paths: StatePaths): DaemonJson | null {
  const raw = readJsonOr(paths.daemonJson);
  if (raw === null) return null;
  const parsed = daemonJsonSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function clearDaemonJson(paths: StatePaths): void {
  if (existsSync(paths.daemonJson)) rmSync(paths.daemonJson);
}
