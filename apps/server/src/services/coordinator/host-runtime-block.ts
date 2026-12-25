import {
  type AccountVendor,
  accountNeedsSignIn,
  accountVendorOfHarnessRuntime,
  accountVendorSignsInOncePerRunner,
  acpAgentIdFromProvider,
  DOUBAO_ACP_AGENT_ID,
  type HarnessRuntime,
  isHarnessRuntime,
  type MachineCapabilities,
  managedUpdateRuntimeSchema,
  normalizeManagedUpdateRuntime,
  parseStoredCapabilities,
  type RuntimeBlock,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine } from '../../db/schema.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import { machineRuntimeAvailable } from '../machines/runtime-availability.js';
import {
  activeServerPiProviderFor,
  expiredServerAccountFor,
  SERVER_HOST_MACHINE_ID,
  serverVendorForPiProvider,
} from '../machines/server-host-accounts.js';
import { keylessEndpoint } from '../providers/routing-rules.js';
import {
  harnessRuntimeForTeamProvider,
  providerHasServerApiKey,
} from '../tasks/dispatch-eligibility.js';
import { coordinatorRoute } from './coordinator-route.js';

export const SERVER_HOST_NAME = 'Coordinator';

type MachineRow = typeof machine.$inferSelect;

export function coordinatorHostMachine(
  db: Pick<Db, 'select'>,
  teamId: string,
): MachineRow | undefined {
  return db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.kind, 'local'), isNull(machine.retiredAt)))
    .get();
}

function runnerVendorOf(
  db: Pick<Db, 'select'>,
  teamId: string,
  providerId: string,
): AccountVendor | null {
  const runtime = harnessRuntimeForTeamProvider(db, teamId, providerId);
  if (runtime === 'acp') {
    return acpAgentIdFromProvider(providerId) === DOUBAO_ACP_AGENT_ID ? 'doubao' : null;
  }
  return accountVendorOfHarnessRuntime(runtime);
}

export function coordinatorHarnessForVendor(
  db: Db,
  teamId: string,
  vendor: AccountVendor,
): { readonly runtime: Exclude<HarnessRuntime, 'pi'>; readonly provider: string } | null {
  const rule = coordinatorRoute(db, teamId);
  if (rule === null || runnerVendorOf(db, teamId, rule.provider) !== vendor) return null;
  const runtime = harnessRuntimeForTeamProvider(db, teamId, rule.provider);
  if (runtime === undefined || !isHarnessRuntime(runtime) || runtime === 'pi') return null;
  return { runtime, provider: rule.provider };
}

function hostBlock(
  host: MachineRow,
  capabilities: MachineCapabilities | null,
  vendor: AccountVendor,
): RuntimeBlock | null {
  const at = { machineId: host.id, machineName: host.name, vendor };
  const runtime = managedUpdateRuntimeSchema.safeParse(vendor).data;
  const normalized = runtime === undefined ? undefined : normalizeManagedUpdateRuntime(runtime);
  const inventory =
    normalized === undefined
      ? undefined
      : capabilities?.runtimes?.find((entry) => entry.runtime === normalized);
  if (runtime !== undefined && inventory?.installState === 'not_found') {
    return { reason: 'not_installed', ...at, runtime };
  }
  if (runtime !== undefined && normalized !== undefined && inventory === undefined) {
    const available =
      normalized === 'doubao'
        ? capabilities?.acp?.agents.some(
            (agent) => agent.id === DOUBAO_ACP_AGENT_ID && agent.status === 'available',
          ) === true
        : machineRuntimeAvailable(
            { capabilities, claudeCodeReport: host.claudeCodeReport },
            normalized,
          );
    if (!available) {
      return { reason: 'not_installed', ...at, runtime };
    }
  }
  const slot = capabilities?.accounts?.[vendor];
  if (slot === undefined || slot.accounts.some((account) => !accountNeedsSignIn(account))) {
    return null;
  }
  if (slot.accounts.length === 0 && !accountVendorSignsInOncePerRunner(vendor)) return null;
  const expired =
    slot.accounts.find((account) => account.id === slot.activeAccountId) ?? slot.accounts[0];
  return expired === undefined
    ? { reason: 'signed_out', ...at }
    : { reason: 'signed_out', ...at, signInAgainAccountId: expired.id };
}

export function coordinatorRuntimeBlock(
  db: Pick<Db, 'select'>,
  teamId: string,
  providerId: string | null | undefined,
): RuntimeBlock | null {
  if (providerId == null) return null;
  const serverVendor = serverVendorForPiProvider(providerId);
  if (serverVendor !== null && harnessRuntimeForTeamProvider(db, teamId, providerId) === 'pi') {
    if (providerHasServerApiKey(db, teamId, providerId) || keylessEndpoint(providerId)) return null;
    if (activeServerPiProviderFor(db, providerId) !== null) return null;
    const expired = expiredServerAccountFor(db, serverVendor);
    return {
      reason: 'signed_out',
      machineId: SERVER_HOST_MACHINE_ID,
      machineName: SERVER_HOST_NAME,
      vendor: serverVendor,
      ...(expired === null ? {} : { signInAgainAccountId: expired }),
    };
  }
  const vendor = runnerVendorOf(db, teamId, providerId);
  if (vendor === null) return null;
  const host = coordinatorHostMachine(db, teamId);
  if (host === undefined) return null;
  return hostBlock(host, parseStoredCapabilities(host.capabilities) ?? null, vendor);
}

export function installMissingCoordinatorRuntime(
  deps: { db: Pick<Db, 'select'>; machineHub?: Pick<MachineWakeHub, 'pushRuntimeUpdate'> },
  teamId: string,
  providerId: string | null | undefined,
): RuntimeBlock | null {
  const block = coordinatorRuntimeBlock(deps.db, teamId, providerId);
  if (block?.reason === 'not_installed') {
    deps.machineHub?.pushRuntimeUpdate(block.machineId, block.runtime);
  }
  return block;
}

export function runtimeBlockMessage(block: RuntimeBlock): string {
  return block.reason === 'not_installed'
    ? `Coordinator runtime ${block.vendor} is not installed on ${block.machineName}`
    : `Coordinator runtime ${block.vendor} is signed out on ${block.machineName}`;
}
