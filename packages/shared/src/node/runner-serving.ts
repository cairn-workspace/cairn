import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { type MachineJson, machineJsonSchema } from '../protocol/executor.js';
import { machineRecordSchema } from '../protocol/machine.js';
import { standardLegacyRunnerHomes } from './host-identity.js';
import { storedMachineBearer } from './runner-credential.js';

const MAX_MACHINE_JSON_BYTES = 16_384;
const DEFAULT_PROBE_TIMEOUT_MS = 4_000;

interface ServingRunner {
  home: string;
  machineId: string;
  name: string;
}

export function runnerServingHomes(opts: {
  home: string;
  platform?: NodeJS.Platform;
  userHome?: string;
  extraHomes?: readonly string[];
}): string[] {
  return standardLegacyRunnerHomes({
    home: opts.home,
    platform: opts.platform ?? process.platform,
    userHome: opts.userHome ?? homedir(),
    ...(opts.extraHomes !== undefined ? { extraHomes: opts.extraHomes } : {}),
  });
}

function readMachineJson(home: string): MachineJson | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(join(home, 'machine.json'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_MACHINE_JSON_BYTES) return undefined;
    const parsed = machineJsonSchema.safeParse(JSON.parse(readFileSync(fd, 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export async function findServingRunner(opts: {
  homes: readonly string[];
  origin: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ServingRunner | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  let origin: string;
  try {
    origin = new URL(opts.origin).origin;
  } catch {
    return null;
  }
  const seenHomes = new Set<string>();
  const seenMachines = new Set<string>();
  for (const home of opts.homes) {
    const resolved = resolve(home);
    if (seenHomes.has(resolved)) continue;
    seenHomes.add(resolved);
    const machine = readMachineJson(resolved);
    if (machine === undefined || seenMachines.has(machine.machineId)) continue;
    seenMachines.add(machine.machineId);
    let record: unknown;
    try {
      const bearer = await storedMachineBearer(resolved, machine, origin, fetchImpl);
      if (bearer === undefined) continue;
      const response = await fetchImpl(`${origin}/api/machine/me`, {
        headers: { Authorization: `Bearer ${bearer}` },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) continue;
      record = await response.json();
    } catch {
      continue;
    }
    const parsed = machineRecordSchema.safeParse(record);
    if (!parsed.success || !parsed.data.online) continue;
    return { home: resolved, machineId: parsed.data.id, name: parsed.data.name };
  }
  return null;
}
