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
import { keylessEndpoint } from '../../accounts/providers/routing-rules.js';
import type { Db } from '../../db/client.js';
import { machine } from '../../db/schema.js';
import type { MachineWakeHub } from '../../machines/machine-wake-hub.js';
import {
  activeServerPiProviderFor,
  expiredServerAccountFor,
  SERVER_HOST_MACHINE_ID,
  serverVendorForPiProvider,
} from '../../machines/server-host-accounts.js';
import {
  harnessRuntimeForTeamProvider,
  providerHasServerApiKey,
} from '../../runtime/tasks/dispatch-eligibility.js';
import { coordinatorRoute } from './coordinator-route.js';

export const SERVER_HOST_NAME = 'Coordinator';

type MachineRow = typeof machine.$inferSelect;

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

const RUNTIME_MISSING = /is unavailable:\s*(not_found|not_installed|unsupported)\b/i;

function runtimeNotInstalled(
  host: MachineRow,
  capabilities: MachineCapabilities | null,
  normalized: ReturnType<typeof normalizeManagedUpdateRuntime>,
  missingAtLaunch: boolean,
): boolean {
  const inventory = capabilities?.runtimes?.find((entry) => entry.runtime === normalized);
  if (inventory !== undefined) return inventory.installState === 'not_found';
  if (missingAtLaunch) return true;
  if (normalized === 'claude') return host.claudeCodeReport?.installed === false;
  if (normalized === 'devin') return capabilities?.devin?.installed === false;
  if (normalized === 'antigravity') return capabilities?.antigravity?.installed === false;
  if (normalized === 'doubao') {
    const agent = capabilities?.acp?.agents.find((entry) => entry.id === DOUBAO_ACP_AGENT_ID);
    return agent !== undefined && agent.status !== 'available';
  }
  return false;
}

function hostBlock(
  host: MachineRow,
  capabilities: MachineCapabilities | null,
  vendor: AccountVendor,
  missingAtLaunch: boolean,
): RuntimeBlock | null {
  const at = { machineId: host.id, machineName: host.name, vendor };
  const runtime = managedUpdateRuntimeSchema.safeParse(vendor).data;
  const normalized = runtime === undefined ? undefined : normalizeManagedUpdateRuntime(runtime);
  if (
    runtime !== undefined &&
    normalized !== undefined &&
    runtimeNotInstalled(host, capabilities, normalized, missingAtLaunch)
  ) {
    return { reason: 'not_installed', ...at, runtime };
  }
  const slot = capabilities?.accounts?.[vendor];
  if (slot === undefined || slot.accounts.some((account) => !accountNeedsSignIn(account))) {
    return null;
  }
  if (slot.accounts.length === 0) {
    if (!accountVendorSignsInOncePerRunner(vendor)) return null;
    if (slot.detected !== undefined) return null;
    if (
      normalized !== undefined &&
      capabilities?.runtimes?.some(
        (entry) => entry.runtime === normalized && entry.authState === 'logged_in',
      )
    ) {
      return null;
    }
  }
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
  launchError = '',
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
  const hosts = db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.kind, 'local'), isNull(machine.retiredAt)))
    .all();
  if (hosts.length === 0) return null;
  const missingAtLaunch = RUNTIME_MISSING.test(launchError);
  let firstBlock: RuntimeBlock | null = null;
  for (const host of hosts) {
    const block = hostBlock(
      host,
      parseStoredCapabilities(host.capabilities) ?? null,
      vendor,
      missingAtLaunch,
    );
    if (block === null) return null;
    if (
      firstBlock === null ||
      (firstBlock.reason === 'not_installed' && block.reason === 'signed_out')
    ) {
      firstBlock = block;
    }
  }
  return firstBlock;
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

export function createPrewarmUnavailableGuard() {
  const keys = new Set<string>();
  return {
    launch(key: string, run: () => Promise<unknown>, onError: (error: unknown) => void): void {
      if (keys.has(key)) return;
      void run()
        .then(() => {
          keys.delete(key);
        })
        .catch((error: unknown) => {
          if (RUNTIME_MISSING.test(String(error))) {
            keys.add(key);
          }
          onError(error);
        });
    },
  };
}

export function buildPrewarmInput<R extends string>(
  target: { id: string; teamId: string; projectId: string | null },
  launch: {
    resolvedProvider?: string;
    formattedModel?: string;
    runtime?: R;
    effort?: string;
  },
) {
  if (!launch.resolvedProvider || !launch.formattedModel) return null;
  return {
    teamId: target.teamId,
    threadId: target.id,
    projectId: target.projectId,
    ...(launch.runtime !== undefined ? { runtime: launch.runtime } : {}),
    provider: launch.resolvedProvider,
    model: launch.formattedModel,
    ...(launch.effort !== undefined ? { effort: launch.effort } : {}),
  };
}
