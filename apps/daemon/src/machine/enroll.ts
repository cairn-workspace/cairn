import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { enrollDisplayName } from '@cairn/shared';
import { type DeviceKey, type DeviceProof, ensureDeviceKey } from '@cairn/shared/runner-credential';
import { z } from 'zod';
import { MachineApiError, type MachineClient } from './client.js';
import { writePrivateFile } from './private-fs.js';
import type { StatePaths } from './state.js';
import { saveMachineJson } from './state.js';

const ENROLL_TTL_MS = 10 * 60 * 1000;
const POLL_INTERVAL_MS = 2_000;

const pendingSchema = z.object({
  enrollId: z.string().min(1),
  url: z.string().min(1),
  code: z.string().optional(),
  pollSecret: z.string().min(1).optional(),
  expiresAt: z.number(),
  serverUrl: z.string().optional(),
  name: z.string().optional(),
  hostKey: z.string().optional(),
  legacyHostKeys: z.array(z.string()).optional(),
});

export type PendingEnrollment = z.infer<typeof pendingSchema>;

export interface EnrollIo {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  stop?: AbortSignal;
}

export interface EnrolledMachine {
  machineId: string;
  token: string;
  teamId: string;
  serverUrl: string;
  fallbackServerUrls?: string[];
}

export class RetryableEnrollmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableEnrollmentError';
  }
}

function pendingPath(paths: StatePaths): string {
  return join(paths.home, 'enroll.json');
}

function readPending(path: string): PendingEnrollment | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = pendingSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

interface DeviceProver {
  deviceProof(key: DeviceKey): Promise<DeviceProof | undefined>;
}

export type EnrollApi = Pick<MachineClient, 'enrollStart' | 'enrollPoll'>;

function asEnrollApi(client: unknown): EnrollApi {
  const candidate = client as Partial<EnrollApi>;
  if (typeof candidate?.enrollStart !== 'function' || typeof candidate.enrollPoll !== 'function')
    throw new Error('this daemon client cannot start a browser enrollment');
  return candidate as EnrollApi;
}

export async function enrollThroughBrowser(
  client: unknown,
  paths: StatePaths,
  serverUrl: string,
  name: string,
  io: EnrollIo,
  hostKey?: string,
  legacyHostKeys?: readonly string[],
): Promise<EnrolledMachine> {
  const api = asEnrollApi(client);
  const path = pendingPath(paths);
  let pending = readPending(path);
  const normalizedLegacy = legacyHostKeys?.filter((key) => key !== hostKey) ?? [];
  if (
    pending !== null &&
    (pending.expiresAt <= io.now() ||
      pending.pollSecret === undefined ||
      (pending.serverUrl !== undefined && pending.serverUrl !== serverUrl) ||
      (pending.name !== undefined && pending.name !== name) ||
      (hostKey !== undefined && pending.hostKey !== hostKey))
  ) {
    rmSync(path, { force: true });
    pending = null;
  }
  if (pending === null) {
    const started = await api.enrollStart({
      name,
      ...((await (client as Partial<DeviceProver>).deviceProof?.(ensureDeviceKey(paths.home))) ??
        {}),
      ...(hostKey !== undefined ? { hostKey } : {}),
      ...(normalizedLegacy.length > 0 ? { legacyHostKeys: normalizedLegacy } : {}),
    });
    pending = {
      enrollId: started.enrollId,
      url: started.url,
      ...(started.code !== undefined ? { code: started.code } : {}),
      ...(started.pollSecret !== undefined ? { pollSecret: started.pollSecret } : {}),
      expiresAt: io.now() + ENROLL_TTL_MS,
      serverUrl,
      name,
      ...(hostKey !== undefined ? { hostKey } : {}),
      ...(normalizedLegacy.length > 0 ? { legacyHostKeys: normalizedLegacy } : {}),
    };
    writePrivateFile(path, `${JSON.stringify(pending, null, 2)}\n`);
    io.log(
      `Open ${pending.url} and approve this machine${machineNameSuffix(name)} (expires in 10 minutes).`,
    );
  } else {
    io.log(
      `Waiting for approval of the pending enrollment: ${pending.url}${machineNameSuffix(name)}`,
    );
  }
  if (pending.code !== undefined) {
    io.log(`Or type approval code ${pending.code} in Add Runner.`);
  }
  for (;;) {
    if (io.stop?.aborted === true) throw new Error('enrollment stopped before approval');
    let polled: Awaited<ReturnType<EnrollApi['enrollPoll']>>;
    try {
      polled = await api.enrollPoll(pending.enrollId, pending.pollSecret);
    } catch (error) {
      if (error instanceof MachineApiError && error.status === 403) {
        rmSync(path, { force: true });
      }
      throw error;
    }
    if (polled.status === 'authorized') {
      if (polled.machine === undefined) {
        rmSync(path, { force: true });
        throw new RetryableEnrollmentError(
          'enrollment credentials were already claimed or missing poll secret; starting a new enrollment',
        );
      }
      if (existsSync(paths.machineJson))
        throw new Error('machine.json appeared during enrollment: refusing to overwrite it');
      const machine: EnrolledMachine = {
        machineId: polled.machine.machineId,
        token: polled.machine.token,
        teamId: polled.machine.teamId,
        serverUrl: polled.machine.serverUrl,
        ...(polled.machine.fallbackServerUrls !== undefined &&
        polled.machine.fallbackServerUrls.length > 0
          ? { fallbackServerUrls: polled.machine.fallbackServerUrls }
          : {}),
      };
      saveMachineJson(paths, {
        machineId: machine.machineId,
        token: machine.token,
        teamId: machine.teamId,
        serverUrl: machine.serverUrl,
        ...(machine.fallbackServerUrls !== undefined
          ? { fallbackServerUrls: machine.fallbackServerUrls }
          : {}),
        ...(hostKey !== undefined ? { hostKey } : {}),
      });
      rmSync(path, { force: true });
      return machine;
    }
    if (polled.status === 'rejected') {
      rmSync(path, { force: true });
      throw new Error('the owner rejected this machine; not starting a new enrollment');
    }
    if (polled.status === 'expired') {
      rmSync(path, { force: true });
      throw new RetryableEnrollmentError(
        'enrollment expired: nobody approved this machine within 10 minutes; starting a new enrollment',
      );
    }
    if (io.now() >= pending.expiresAt) {
      rmSync(path, { force: true });
      throw new RetryableEnrollmentError(
        'enrollment expired: nobody approved this machine within 10 minutes; starting a new enrollment',
      );
    }
    await io.sleep(POLL_INTERVAL_MS);
  }
}

export function machineNameSuffix(name: string): string {
  const shown = enrollDisplayName(name);
  return shown === undefined ? '' : ` (machine name: ${shown})`;
}

export interface PendingApproval {
  url: string;
  code?: string;
  name?: string;
}

export function readPendingApproval(paths: StatePaths, now = Date.now()): PendingApproval | null {
  const pending = readPending(pendingPath(paths));
  if (pending === null || pending.expiresAt <= now) return null;
  return {
    url: pending.url,
    ...(pending.code !== undefined ? { code: pending.code } : {}),
    ...(pending.name !== undefined ? { name: pending.name } : {}),
  };
}

export async function pendingEnrollment(
  paths: StatePaths,
  serverUrl: string,
  waitMs: number,
  sleep: (ms: number) => Promise<void>,
  now: () => number,
  name?: string,
): Promise<PendingApproval | null> {
  const deadline = now() + waitMs;
  for (;;) {
    if (existsSync(paths.machineJson)) return null;
    const pending = readPending(pendingPath(paths));
    if (
      pending !== null &&
      pending.expiresAt > now() &&
      (pending.serverUrl === undefined || pending.serverUrl === serverUrl) &&
      (pending.name === undefined || name === undefined || pending.name === name)
    ) {
      return {
        url: pending.url,
        ...(pending.code !== undefined ? { code: pending.code } : {}),
        ...(pending.name !== undefined ? { name: pending.name } : {}),
      };
    }
    if (now() >= deadline) return null;
    await sleep(200);
  }
}
